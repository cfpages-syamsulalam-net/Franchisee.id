#!/usr/bin/env node
// Renders /profil with the real page scripts as each role and checks what that role sees.
// The rules being checked are written in docs/product/PROFILE_ROLES.md.
import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";

const astro = fs.readFileSync(new URL("../src/pages/profil/index.astro", import.meta.url), "utf8");
const scripts = [...astro.matchAll(/src="\/js\/(profile-[a-z-]+)\.js/g)].map((m) => m[1]);
const sources = scripts.map((name) => fs.readFileSync(new URL("../js/" + name + ".js", import.meta.url), "utf8"));

async function render(user, { search = "", hash = "", data = {} } = {}) {
  const root = { innerHTML: "", querySelector: () => null, addEventListener() {} };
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
    fetch: async (url) => ({ ok: true, json: async () => (String(url).startsWith("/profile-data") ? payload : { success: true, data: [] }) }),
  };
  window.fetch = context.fetch;
  vm.createContext(context);
  for (const source of sources) vm.runInContext(source, context);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.match(root.innerHTML, /fr-profile-layout/, "the profile did not render: " + root.innerHTML.slice(0, 200));
  return root.innerHTML;
}

const tabs = (html) => [...html.matchAll(/data-profile-tab="([a-z]+)"/g)].map((m) => m[1]);
const PROOF = /id="bukti-merek"/;
const franchisee = { roles: ["franchisee"] };
const franchisor = { roles: ["franchisor"] };

// Franchisee: looks for opportunities, never sees brand-owner work.
let html = await render(franchisee);
assert.deepEqual(tabs(html), ["summary", "account", "franchisee", "opportunities"]);
assert.doesNotMatch(html, PROOF);
assert.doesNotMatch(html, /Bukti Merek|Riwayat Pengajuan/);
for (const tab of ["account", "franchisee", "opportunities", "listing"]) {
  assert.doesNotMatch(await render(franchisee, { search: "?tab=" + tab }), PROOF, "franchisee " + tab);
}
// An objection to a listing is the one case where a franchisee gets the proof form.
assert.match(await render(franchisee, { search: "?takedown=some-brand" }), PROOF);

// Franchisor: the proof section belongs to the Listing tab and nowhere else.
html = await render(franchisor);
assert.ok(tabs(html).includes("listing") && !tabs(html).includes("opportunities"));
assert.doesNotMatch(html, PROOF);
for (const tab of ["account", "franchisor", "leads", "claims", "membership", "analytics"]) {
  assert.doesNotMatch(await render(franchisor, { search: "?tab=" + tab }), PROOF, "franchisor " + tab);
}
assert.match(await render(franchisor, { search: "?tab=listing" }), PROOF);
assert.match(await render(franchisor, { search: "?tab=summary", hash: "#bukti-merek" }), PROOF, "old links must still land on it");

// Own records stay reachable without the franchisor role, on the summary only.
const own = { application_history: [{ review_id: "r2", brand_name: "Lama" }] };
assert.match(await render(franchisee, { data: own }), PROOF);
assert.doesNotMatch(await render(franchisee, { data: own, search: "?tab=account" }), PROOF);
assert.doesNotMatch(await render(franchisee, { search: "?takedown=%20" }), PROOF);
assert.match(await render(franchisor, { search: "?listing=fr_1" }), PROOF, "a listing link lands on the Listing tab");
assert.match(await render(franchisor, { search: "?tab=summary&listing=fr_1" }), PROOF, "also without the anchor");

// A waiting declaration is the next step the franchisor is sent to.
html = await render(franchisor, { data: { application_history: [{ review_id: "r1", awaiting_declaration: true, brand_name: "Uji" }] } });
assert.match(html, /href="\/profil\/\?tab=listing#bukti-merek"/);

console.log("Profile role check passed");
