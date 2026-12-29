// Every choice of a required radio group must let the step pass, not only the button that carries `required`.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const values = ["registered", "process", "none"];
function step(checked) {
  const radios = values.map((value, index) => ({
    name: "haki_status", value, required: index === 0, checked: value === checked,
    classList: { add() {}, remove() {} }, closest: () => null, focus() {}, scrollIntoView() {},
  }));
  return {
    querySelectorAll(selector) {
      if (selector === 'input[type="radio"][required]') return radios.filter(radio => radio.required);
      if (selector === 'input[type="radio"][name="haki_status"]') return radios;
      return [];
    },
    querySelector: () => null,
  };
}

let current;
const window = { FranchiseForm: { state: {} }, location: { search: "" }, addEventListener() {} };
runInNewContext(readFileSync("js/form-03-navigation-steps.js", "utf8"), {
  window,
  document: { getElementById: () => current, querySelectorAll: () => [], addEventListener() {} },
  URLSearchParams, console, setTimeout: () => 0, localStorage: { getItem: () => null, setItem() {} },
});

for (const value of values) {
  current = step(value);
  assert.equal(window.validateStep(1), true, `haki_status=${value} must pass the step`);
}
current = step(null);
assert.equal(window.validateStep(1), false, "no choice must still be refused");
console.log("Required radio groups accept every choice and refuse none.");
