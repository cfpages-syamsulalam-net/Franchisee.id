// Renders /profil with the real page scripts and made-up data, for the offline checks.
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const astro = fs.readFileSync(new URL("../../src/pages/profil/index.astro", import.meta.url), "utf8");
const scripts = [...astro.matchAll(/src="\/js\/(profile-[a-z-]+)\.js/g)].map((m) => m[1]);
const sources = scripts.map((name) => fs.readFileSync(new URL("../../js/" + name + ".js", import.meta.url), "utf8"));

export async function renderProfile(user, { search = "", hash = "", data = {}, listeners = {}, calls = [] } = {}) {
  // `listeners` and `calls` let a check act on the page and see what it sends.
  const root = { innerHTML: "", querySelector: () => null, addEventListener(type, handler) { listeners[type] = handler; } };
  const document = { querySelector: () => root, getElementById: () => null, addEventListener() {} };
  const payload = {
    success: true,
    user: { id: "u1", display_name: "Uji", email: "uji@example.test", ...user },
    completion: { franchisee: true, franchisor: false },
    owned_franchises: [], brand_proofs: [], saved_opportunities: [], claims: [], franchisor_leads: [], franchisee_leads: [],
    recommended_opportunities: [], applicant_notices: [], application_history: [],
    ...data,
  };
  const window = {
    document,
    location: { search, hash, pathname: "/profil/" },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    FranchiseAuth: { init: async () => ({ session: { id: "s1" }, user: { id: "u1" } }), getAuthHeaders: async () => ({}) },
    FranchiseFetch: { readJson: async (response) => response.json() },
    setTimeout, clearTimeout,
  };
  const context = {
    window, document, localStorage: window.localStorage, console, setTimeout, clearTimeout, URLSearchParams, URL, AbortController, Intl,
    fetch: async (url, options) => (calls.push({ url: String(url), options }), { ok: true, json: async () => (String(url).startsWith("/profile-data") ? payload : { success: true, data: [] }) }),
  };
  window.fetch = context.fetch;
  vm.createContext(context);
  for (const source of sources) vm.runInContext(source, context);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.match(root.innerHTML, /fr-profile-layout/, "the profile did not render: " + root.innerHTML.slice(0, 200));
  return root.innerHTML;
}
