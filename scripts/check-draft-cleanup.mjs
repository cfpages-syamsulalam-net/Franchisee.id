// After a successful submission the saved draft must stay gone, even though leaving the page saves drafts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const store = new Map();
const window = { FranchiseForm: {}, location: { pathname: "/daftar/", search: "" }, addEventListener() {} };
runInNewContext(readFileSync("js/form-01-state-helpers.js", "utf8"), {
  window, console, setTimeout: () => 0, clearInterval() {}, setInterval: () => 0,
  document: { getElementById: () => null, querySelector: () => null, querySelectorAll: () => [], addEventListener() {} },
  localStorage: { getItem: k => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: k => store.delete(k) },
  FormData: class { entries() { return [["brand_name", "Contoh"]]; } },
});
const FF = window.FranchiseForm;
const form = { querySelector: () => null, querySelectorAll: () => [] };

FF.saveFranchisorDraft(form);
assert.equal(store.size, 1, "a draft is saved while the form is being filled");
store.clear();
FF.submissionDone = true;
FF.saveFranchisorDraft(form);
FF.saveFranchiseeDraft(form);
assert.equal(store.size, 0, "nothing is saved again after a successful submission");

const submit = readFileSync("js/form-06-submit-validation.js", "utf8");
assert.ok(submit.indexOf("FF.submissionDone = true") < submit.indexOf("title: 'Berhasil!'"),
  "drafts are cleared before the success dialog, not after its button");
console.log("Drafts stay cleared after a successful submission.");
