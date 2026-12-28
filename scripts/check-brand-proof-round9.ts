// Round 9 reproductions (findings-9: F11) through the shipped browser scripts and handlers.
// Offline only.
// Run from app/:  pnpm exec tsx scripts/check-brand-proof-round9.ts
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";

import { certificateResult, makeWorld, openProfile, startProof, toCertificateLease } from "./check-brand-proof-round6";
import { badgeCase, takedownCase } from "./check-brand-proof-round8";

type Case = typeof badgeCase | typeof takedownCase;
type Page = Awaited<ReturnType<typeof openProfile>>;
type SignIn = { session: string; user: string } | null;

const APP_DIR = path.resolve(__dirname, "..");
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 150));

// Holds the first request the predicate matches until released.
export function holdFirst(match: (url: URL) => boolean) {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let taken = false;
  return {
    gate: (url: URL) => { if (taken || !match(url)) return null; taken = true; return held; },
    release,
    get taken() { return taken; },
  };
}
const profileRead = (url: URL) => url.pathname === "/profile-data";
const targetRead = (url: URL) => url.pathname === "/get-franchises";
const action = (url: URL) => url.pathname === "/trademark-proof" && !url.search;
const letter = (url: URL) => url.searchParams.get("action") === "letter";

// The page shows one revision still being checked and a second one that can be cancelled.
// The first check then completes on the server, so the next refresh brings its preview.
async function openBeforeReady(c: Case) {
  const w = await makeWorld();
  w.run("DELETE FROM legacy_declaration_holds");
  const first = await toCertificateLease(w, c.first);
  const cert = await certificateResult(w, first.lease);
  const second = await startProof(w, c.second);
  assert.equal(second.status, 201, `second revision: ${JSON.stringify(second.json)}`);
  const page = await openProfile(w, c.owner, c.search);
  assert.equal((await w.worker(cert.body)).status, 200, "result accepted");
  assert.ok(!page.history().includes("data-proof-preview"), `${c.purpose}: no preview before the refresh`);
  return { w, page, proofId: first.proofId, secondId: second.json.proof.id as string };
}

const holderShown = (page: Page) => page.html().includes("Budi Sintetis") || page.history().includes("Budi Sintetis");

export function assertCleared(page: Page, ids: string[], label: string) {
  assert.equal(page.form, null, `${label}: a proof form and its file controls are still on the page`);
  assert.equal(page.history(), "", `${label}: history still on the page`);
  for (const id of ids) assert.ok(!page.html().includes(id), `${label}: ${id} still on the page`);
  assert.ok(!holderShown(page) && !page.html().includes("data-proof-preview"), `${label}: preview still on the page`);
}

export const changes = (c: Case): Array<[string, SignIn]> => [
  ["sign-in ended", null],
  ["another user", { session: "s", user: c.other }],
  ["another session", { session: "s2", user: c.owner }],
];

// A refresh whose profile (or complaint target) answer arrives after the sign-in has ended or changed.
async function lateRefresh() {
  for (const c of [badgeCase, takedownCase]) {
    // Control: with the sign-in unchanged the held answer brings the ready preview and its controls.
    {
      const s = await openBeforeReady(c);
      const read = holdFirst(profileRead);
      s.page.gate.afterResponse = read.gate;
      const clicking = s.page.click("data-proof-cancel", s.secondId);
      await settle();
      assert.ok(read.taken, `${c.purpose} control: the refresh is pending`);
      read.release();
      await clicking;
      assert.ok(s.page.history().includes(`data-proof-preview="${s.proofId}"`), `${c.purpose} control: preview`);
      assert.ok(s.page.history().includes(`data-proof-download="${s.proofId}"`), `${c.purpose} control: download`);
      assert.equal(s.page.reloads, 0);
    }
    const stages = c.purpose === "takedown" ? ["profile", "complaint target"] : ["profile"];
    for (const stage of stages) {
      for (const [name, next] of changes(c)) {
        for (const silent of [false, true]) {
          const label = `F11 ${c.purpose}, ${stage} read pending, ${name}${silent ? ", no notice" : ""}`;
          const s = await openBeforeReady(c);
          const read = holdFirst(stage === "profile" ? profileRead : targetRead);
          if (stage === "profile") s.page.gate.afterResponse = read.gate;
          else s.page.gate.hold = read.gate;
          const clicking = s.page.click("data-proof-cancel", s.secondId);
          await settle();
          assert.ok(read.taken, `${label}: pending`);
          s.page.changeSignIn(next, { silent });
          if (!silent) {
            // Cleared at once, before the navigation the navbar asks for has happened.
            assertCleared(s.page, [s.proofId, s.secondId], `${label}, before delivery`);
            // The navbar watches the session id only.
            assert.equal(s.page.reloads, next && next.session === "s" ? 0 : 1, `${label}: reload requests`);
          }
          const sent = s.page.calls.length;
          read.release();
          await clicking;
          assertCleared(s.page, [s.proofId, s.secondId], label);
          assert.deepEqual(s.page.calls.slice(sent), [], `${label}: a stale refresh asked for more`);
          await s.page.tab("summary");
          await s.page.tab("franchisor");
          assertCleared(s.page, [s.proofId, s.secondId], `${label}, after a tab click`);
        }
      }
    }
  }
}

// The sign-in ends before the refresh has read anything: nothing is read.
async function noReadAfterSignOut() {
  const c = badgeCase;
  // While the action itself is in flight.
  {
    const s = await openBeforeReady(c);
    const posted = holdFirst(action);
    s.page.gate.hold = posted.gate;
    const clicking = s.page.click("data-proof-cancel", s.secondId);
    await settle();
    s.page.changeSignIn(null, { silent: true });
    const sent = s.page.calls.length;
    posted.release();
    await clicking;
    assert.deepEqual(s.page.calls.slice(sent), [], "F11: a refresh read the profile with nobody signed in");
    assertCleared(s.page, [s.proofId, s.secondId], "F11 signed out during the action");
  }
  // While the refresh is authenticating.
  {
    const s = await openBeforeReady(c);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    s.page.gate.afterResponse = (url) => { if (action(url)) s.page.gate.auth = () => held; return null; };
    const clicking = s.page.click("data-proof-cancel", s.secondId);
    await settle();
    s.page.changeSignIn(null, { silent: true });
    const sent = s.page.calls.length;
    release();
    await clicking;
    assert.deepEqual(s.page.calls.slice(sent), [], "F11: a refresh read the profile for a sign-in that ended");
    assertCleared(s.page, [s.proofId, s.secondId], "F11 signed out during authentication");
  }
}

// The same account refreshes twice and the older answer arrives last: the newer page stays.
async function overtaken() {
  for (const [c, stage] of [[badgeCase, "profile"], [takedownCase, "complaint target"]] as const) {
    const label = `F11 ${c.purpose}, older ${stage} answer`;
    const s = await openBeforeReady(c);
    const read = holdFirst(stage === "profile" ? profileRead : targetRead);
    if (stage === "profile") s.page.gate.afterResponse = read.gate;
    else s.page.gate.hold = read.gate;
    const older = s.page.click("data-proof-cancel", s.secondId);
    await settle();
    await s.page.click("data-proof-cancel", s.proofId);
    const newer = s.page.form;
    const shown = s.page.history();
    read.release();
    await older;
    assert.ok(s.page.form === newer, `${label}: rendered over the newer page`);
    assert.equal(s.page.history(), shown, label);
  }
}

// A page already showing the preview: a tab click after an unannounced sign-out, and a letter download in flight.
async function alreadyShown() {
  for (const c of [badgeCase, takedownCase]) {
    const open = async () => {
      const s = await openBeforeReady(c);
      await s.page.click("data-proof-cancel", s.secondId);
      assert.ok(s.page.history().includes(`data-proof-download="${s.proofId}"`), `${c.purpose}: ready`);
      return s;
    };
    {
      const s = await open();
      s.page.changeSignIn(null, { silent: true });
      await s.page.tab("summary");
      await s.page.tab("summary");
      assertCleared(s.page, [s.proofId], `F11 ${c.purpose}, tab click after sign-out`);
    }
    for (const [name, next] of [["unchanged", undefined], ...changes(c)] as Array<[string, SignIn | undefined]>) {
      for (const silent of next === undefined ? [false] : [false, true]) {
        const s = await open();
        const download = holdFirst(letter);
        s.page.gate.afterResponse = download.gate;
        const clicking = s.page.click("data-proof-download", s.proofId);
        await settle();
        assert.ok(download.taken, "letter requested");
        if (next !== undefined) s.page.changeSignIn(next, { silent });
        download.release();
        await clicking;
        const label = `F11 ${c.purpose}, letter in flight, ${name}${silent ? ", no notice" : ""}`;
        assert.equal(s.page.downloads.length, next === undefined ? 1 : 0, `${label}: files saved`);
        if (next !== undefined) assertCleared(s.page, [s.proofId], label);
        else assert.ok(s.page.history().includes(`data-proof-preview="${s.proofId}"`), `${label}: the page stays`);
      }
    }
  }
}

// The new profile and complaint target reach the page together: until both are read, a re-render shows the old page.
async function together() {
  const c = takedownCase;
  const s = await openBeforeReady(c);
  const read = holdFirst(targetRead);
  s.page.gate.hold = read.gate;
  const clicking = s.page.click("data-proof-cancel", s.secondId);
  await settle();
  assert.ok(read.taken, "F11: the complaint target read is pending");
  await s.page.tab("summary");
  assert.ok(!s.page.history().includes("data-proof-preview"), "F11: half of the new profile reached the page");
  assert.ok(s.page.history().includes(`data-proof-cancel="${s.secondId}"`), "F11: the previous page is still whole");
  read.release();
  await clicking;
  assert.ok(s.page.history().includes(`data-proof-preview="${s.proofId}"`), "F11: then the new profile is shown");
}

// A first load that cannot be tied to a signed-in session and user says so, and reads nothing into the page.
async function incompleteSignIn() {
  const w = await makeWorld();
  const page = await openProfile(w, "user_owner", "?listing=merek-ditahan", () => {}, { withoutUser: true });
  assert.ok(page.html().includes("Sesi masuk berubah"), `F11: no message, the page is left as ${JSON.stringify(page.html().slice(0, 80))}`);
  assert.equal(page.form, null);
}

// With no profile on the page, a late save writes nothing to browser storage.
async function lateSave() {
  const written: string[] = [];
  const window: any = { localStorage: { setItem: (key: string) => { written.push(key); } } };
  vm.runInNewContext(readFileSync(path.join(APP_DIR, "js", "profile-opportunities.js"), "utf8"), { window });
  const state: any = { data: { user: { id: "user_owner" } }, savedOpportunities: [{ id: "fr_1" }] };
  const client = window.FranchiseProfileOpportunities.create(state);
  client.persistSavedOpportunities();
  assert.equal(written.length, 1, "F11 control: a signed-in save is written");
  state.data = null;
  client.persistSavedOpportunities();
  assert.equal(written.length, 1, "F11: a save after sign-out reached the shared anonymous entry");
}

const CASES = { lateRefresh, noReadAfterSignOut, overtaken, alreadyShown, together, incompleteSignIn, lateSave };

export async function runRound9(only: string[] = []) {
  const failed: string[] = [];
  for (const [name, test] of Object.entries(CASES)) {
    if (only.length && !only.includes(name)) continue;
    try {
      await test();
      console.log(`ok   F11 ${name}`);
    } catch (err: any) {
      failed.push(name);
      console.log(`FAIL F11 ${name}: ${String(err?.message || err).slice(0, 500)}`);
    }
  }
  if (failed.length) throw new Error(`Round 9 cases failing: ${failed.join(", ")}`);
  console.log("PASS: Part 2b round 9 reproductions");
}

if (require.main === module) {
  runRound9(process.argv.slice(2)).catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
