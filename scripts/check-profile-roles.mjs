#!/usr/bin/env node
// Renders /profil with the real page scripts as each role and checks what that role sees.
// The rules being checked are written in docs/product/PROFILE_ROLES.md.
import assert from "node:assert/strict";
import { renderProfile as render } from "./lib/render-profile.mjs";

const tabs = (html) => [...html.matchAll(/data-profile-tab="([a-z]+)"/g)].map((m) => m[1]);
const PROOF = /id="bukti-merek"/;
const franchisee = { roles: ["franchisee"] };
const franchisor = { roles: ["franchisor"] };

// Franchisee: looks for opportunities, never sees brand-owner work.
let html = await render(franchisee);
assert.deepEqual(tabs(html), ["summary", "account", "franchisee", "opportunities"]);
assert.doesNotMatch(html, PROOF);
assert.doesNotMatch(html, /Cocokkan nama pemegang merek|Riwayat Pengajuan/);
for (const tab of ["account", "franchisee", "opportunities", "listing"]) {
  assert.doesNotMatch(await render(franchisee, { search: "?tab=" + tab }), PROOF, "franchisee " + tab);
}
// An old objection link starts nothing: it shows the same page as no link at all.
assert.doesNotMatch(await render(franchisee, { search: "?takedown=some-brand" }), PROOF);
assert.doesNotMatch(await render(franchisor, { search: "?tab=listing&takedown=some-brand" }), /name="purpose" value="takedown"|keberatan/i);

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
assert.match(await render(franchisor, { search: "?listing=fr_1" }), PROOF, "a listing link lands on the Listing tab");
assert.match(await render(franchisor, { search: "?tab=summary&listing=fr_1" }), PROOF, "also without the anchor");

// A waiting declaration is the next step the franchisor is sent to.
html = await render(franchisor, { data: { application_history: [{ review_id: "r1", awaiting_declaration: true, brand_name: "Uji" }] } });
assert.match(html, /href="\/profil\/\?tab=listing#bukti-merek"/);

console.log("Profile role check passed");
