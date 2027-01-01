// The signed-letter document cases (DESIGN acceptance tests 1-106): synthetic letters of the vida-personal-v1
// shape run through the real verifier. Signature, structure, certificate, revocation and name rules.
//   pnpm exec tsx scripts/check-brand-proof-letter.ts
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { PY_BIN } from "./brand-proof-harness";
// @ts-ignore -- plain JavaScript module
import { ALLOWED_UNVERIFIED_REASONS, INFRA_REASON_CODES, REASON_USER_MESSAGES } from "../functions/_brand-proof-core.js";

const FIXTURES = path.join(__dirname, "brand-proof-vida-fixtures.py");

interface CaseResult {
  name: string;
  expected: string;
  got: string;
}

const dir = mkdtempSync(path.join(tmpdir(), "bp-letter-"));
let results: CaseResult[];
try {
  const out = path.join(dir, "cases.json");
  execFileSync(PY_BIN, [FIXTURES, "--cases", out], {
    timeout: 300000,
    windowsHide: true,
    stdio: ["ignore", "ignore", "pipe"],
    env: { ...process.env, PYTHONWARNINGS: "ignore", PYTHONDONTWRITEBYTECODE: "1" },
  });
  results = JSON.parse(readFileSync(out, "utf8")).results;
} finally {
  rmSync(dir, { recursive: true, force: true });
}

// A case dropped from the list must not pass for a case that succeeded.
assert.ok(results.length >= 171, `only ${results.length} letter cases ran`);
for (const required of [
  "01 four revisions accepted",
  "05 changed original byte",
  "30 signature over other bytes",
  "34 uncovered bytes before evidence",
  "57 look-alike hierarchy",
  "72 request brings its own anchor",
  "85 revoked despite a good answer",
  "99 reordered name",
]) {
  assert.ok(results.some((r) => r.name === required), `missing case: ${required}`);
}

const failed = results.filter((r) => r.got !== r.expected);
for (const r of failed) console.error(`FAIL ${r.name}: expected ${r.expected}, got ${r.got}`);
assert.equal(failed.length, 0, `${failed.length} of ${results.length} letter cases failed`);
// The verifier's refusal codes and the server's allowlist are two lists in two languages: compare the real ones.
const lists = JSON.parse(execFileSync(PY_BIN, ["-c",
  "import json,brand_proof_policy as p,brand_proof_verifier as v;"
  + "print(json.dumps({'document':sorted(p.DOCUMENT_REASON_CODES),'infra':sorted(v.INFRA_ERROR_CODES),"
  + "'unlisted':v.refusal_result('not_a_listed_code')}))",
], {
  cwd: path.join(__dirname, "..", ".github", "scripts"),
  timeout: 60000,
  windowsHide: true,
  encoding: "utf8",
  stdio: ["ignore", "pipe", "pipe"],
  env: { ...process.env, PYTHONWARNINGS: "ignore", PYTHONDONTWRITEBYTECODE: "1" },
})) as { document: string[]; infra: string[]; unlisted: { error_kind: string } };
assert.ok(lists.document.length > 100, "the verifier reason list is missing");
assert.deepEqual(lists.document.filter((code) => !ALLOWED_UNVERIFIED_REASONS.has(code) || !REASON_USER_MESSAGES[code]), [],
  "document reasons the server would not accept or explain");
assert.deepEqual(lists.infra.filter((code) => !INFRA_REASON_CODES.has(code)), [], "infrastructure codes the server would not retry");
assert.equal(lists.unlisted.error_kind, "infrastructure", "an unlisted code is never the applicant's failure");
const messages = Object.values(REASON_USER_MESSAGES) as string[];
assert.deepEqual(messages.filter((m) => /[a-z]+_[a-z]+|verifier|pyhanko/i.test(m)), [], "an internal code reaches the applicant");

// Every reason a case actually produced is a listed one.
const listed = new Set([...lists.document, ...lists.infra]);
assert.deepEqual([...new Set(results.map((r) => r.got))].filter((got) => /^(letter|pdf|djki|cms|trademark)_/.test(got) && !listed.has(got)), [],
  "a case produced an unlisted reason");
console.log(`brand-proof letter: ${results.length} cases passed, ${lists.document.length} refusal reasons matched`);
