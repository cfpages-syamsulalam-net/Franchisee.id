// Fails the build when an address takes a file with no size limit, or a page promises a size the server refuses.
// The limits live in functions/_upload-limits.js.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (path) => readFileSync(join(root, path), "utf8").replace(/\r\n/g, "\n");
// Read as text: the server modules are not loadable by plain Node in this repository.
const table = read("functions/_upload-limits.js");
const mb = Object.fromEntries([...table.matchAll(/^\s*(\w+): (\d+) \* MB,$/gm)].map((match) => [match[1], Number(match[2])]));

// Each address that reads a file, with the text that shows where its limit is applied.
const TAKES_FILE = {
  "profile-upload.js": "size > config.maxBytes",
  "payment-method-upload.js": "MAX_QRIS_BYTES + 64 * 1024",
  "premium-receipt-upload.js": "parseReceiptUpload(request)",
  "trademark-proof.js": "BUDGET.MAX_FILE_BYTES",
};
const LIMIT_SOURCE = {
  "functions/_receipt-assets.js": "MAX_RECEIPT_BYTES = UPLOAD_LIMITS.receipt",
  "functions/_brand-proof-core.js": "MAX_FILE_BYTES: UPLOAD_LIMITS.certificate",
  "functions/payment-method-upload.js": "MAX_QRIS_BYTES = UPLOAD_LIMITS.qris",
  "functions/profile-upload.js": "maxBytes: UPLOAD_LIMITS.proposal",
};
// Where a page states or enforces a size before anything is sent.
const SHOWN = [
  ["js/profile-page.js", `const UPLOAD_LIMIT_MB = { logo: ${mb.logo}, cover: ${mb.cover}, proposal: ${mb.proposal}, certificate: ${mb.certificate}, receipt: ${mb.receipt} };`],
  ["js/profile-franchisor.js", `{ logo: ${mb.logo}, cover: ${mb.cover}, proposal: ${mb.proposal} }`],
  ["js/profile-applicant.js", `sertifikat merek asli dari DJKI (maks. ${mb.certificate} MB)`],
  ["js/profile-applicant.js", `surat yang sudah ditandatangani (maks. ${mb.certificate} MB)`],
  ["js/profile-premium.js", `PDF, maks. ${mb.receipt} MB)`],
  ["js/dashboard-premium-operations.js", `var QRIS_LIMIT_MB = ${mb.qris};`],
  ["src/components/dashboard/DashboardPremiumPanel.astro", `Upload QRIS (maks. ${mb.qris} MB)`],
];

const problems = [];
for (const name of ["logo", "cover", "proposal", "certificate", "receipt", "qris"]) {
  if (!mb[name]) problems.push(`functions/_upload-limits.js has no limit for ${name}`);
}
const takes = /\.formData\(\)|\.arrayBuffer\(\)|request\.body\b|parseReceiptUpload\(/;
for (const entry of readdirSync(join(root, "functions"), { recursive: true })) {
  const name = String(entry).replaceAll("\\", "/");
  if (!/\.(js|mjs|ts)$/.test(name) || name.split("/").some((part) => part.startsWith("_"))) continue;
  if (takes.test(read(`functions/${name}`)) && !TAKES_FILE[name]) problems.push(`${name} reads a file or raw body and has no size limit listed here`);
}
for (const [name, text] of Object.entries(TAKES_FILE)) {
  if (!read(`functions/${name}`).includes(text)) problems.push(`${name} no longer applies its size limit (${text})`);
}
for (const [path, text] of Object.entries(LIMIT_SOURCE)) {
  if (!read(path).includes(text)) problems.push(`${path} no longer takes its limit from _upload-limits.js (${text})`);
}
for (const [path, text] of SHOWN) {
  if (!read(path).includes(text)) problems.push(`${path} does not match the server's limit: expected "${text}"`);
}

if (problems.length) {
  for (const problem of problems) console.error(`FAIL ${problem}`);
  process.exit(1);
}
console.log(`Upload limits: ${Object.keys(TAKES_FILE).length} file-taking addresses bounded, pages agree.`);
