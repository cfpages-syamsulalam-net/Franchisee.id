// Round 10 reproductions (findings-10: F11 proof actions, and the listed retry registration) through the shipped
// browser scripts and handlers. Offline only.
// Run from app/:  pnpm exec tsx scripts/check-brand-proof-round10.ts [group ...]
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

import {
  APP_DIR, budiCert, certificateResult, fetchInput, makeWorld, openProfile, signLetter, startProof, stateOf as stateOfProof,
  toCertificateLease, type World,
} from "./check-brand-proof-round6";
import { badgeCase, takedownCase } from "./check-brand-proof-round8";
import { assertCleared, changes, holdFirst } from "./check-brand-proof-round9";

type Case = typeof badgeCase | typeof takedownCase;
type Page = Awaited<ReturnType<typeof openProfile>>;
type SignIn = { session: string; user: string } | null;
type Point = "entry" | "authentication" | "start answer" | "upload answer";

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 150));
const isStart = (url: URL) => url.pathname === "/trademark-proof" && !url.search;
const isUpload = (url: URL) => url.searchParams.get("action") === "upload_certificate";
const isLetterUpload = (url: URL) => url.searchParams.get("action") === "upload_signed_letter";
const isLetter = (url: URL) => url.searchParams.get("action") === "letter";
const writes = (calls: string[]) => calls.filter((c) => c === "/trademark-proof" || c.includes("action=upload_"));
const proofs = (w: World) => w.rows("SELECT requester_user_id AS user, state FROM brand_proofs ORDER BY created_at, id")
  .map((r) => ({ user: r.user, state: r.state }));

// Holds the next sign-in token.
function holdAuth(page: Page) {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  page.gate.auth = () => { page.gate.auth = null; return held; };
  return release;
}

// The signed-out-of page, the form filled in with a synthetic certificate chosen.
async function filled(c: Case) {
  const w = await makeWorld();
  w.run("DELETE FROM legacy_declaration_holds");
  const page = await openProfile(w, c.owner, c.search);
  if (c.purpose === "badge") await page.pick("kopi-sintetis");
  const f = page.form.fields;
  f.claimed_registration_number.value = "IDM000999888";
  f.claimed_class.value = "43";
  f.certificate_pdf.files = [{ name: "cert.pdf", bytes: budiCert() }];
  f.certificate_pdf.value = "cert.pdf";
  return { w, page };
}

// Submits and stops at the point named; `release` lets the handler go on.
async function submitHeldAt(page: Page, point: Point) {
  let release = () => {};
  if (point === "authentication") release = holdAuth(page);
  if (point === "start answer" || point === "upload answer") {
    const answer = holdFirst(point === "start answer" ? isStart : isUpload);
    page.gate.afterResponse = answer.gate;
    release = answer.release;
  }
  const form = page.form;
  const submitted = page.submit();
  await settle();
  return { form, async finish() { release(); await submitted; await settle(); } };
}

const AFTER: Record<Point, { writes: number; rows: (user: string) => Array<{ user: string; state: string }> }> = {
  "entry": { writes: 0, rows: () => [] },
  "authentication": { writes: 0, rows: () => [] },
  "start answer": { writes: 1, rows: (user) => [{ user, state: "started" }] },
  "upload answer": { writes: 2, rows: (user) => [{ user, state: "certificate_check" }] },
};

async function staleSubmit() {
  // Control: held at each point with nothing changed, the submission completes exactly once.
  for (const c of [badgeCase, takedownCase]) {
    for (const point of ["authentication", "start answer", "upload answer"] as const) {
      const label = `F11 ${c.purpose} control, held at ${point}`;
      const s = await filled(c);
      const run = await submitHeldAt(s.page, point);
      await run.finish();
      assert.equal(writes(s.page.calls).length, 2, `${label}: ${JSON.stringify(writes(s.page.calls))}`);
      assert.deepEqual(proofs(s.w), [{ user: c.owner, state: "certificate_check" }], label);
      assert.equal(s.w.bucket.store.size, 1, `${label}: one stored file`);
    }
  }
  // A sign-in that changes under the form. A notified change clears the page first, so only a silent one can reach entry.
  const c = takedownCase;
  for (const point of ["entry", "authentication", "start answer", "upload answer"] as const) {
    for (const [name, next] of changes(c)) {
      for (const silent of point === "entry" ? [true] : [false, true]) {
        const label = `F11 ${c.purpose}, ${name} at ${point}${silent ? ", no notice" : ""}`;
        const s = await filled(c);
        const change = () => {
          // Silently, the requests would also go out as the new account, as they would with a real token.
          if (silent && next) s.page.setUser(next.user);
          s.page.changeSignIn(next, { silent });
        };
        if (point === "entry") change();
        const run = await submitHeldAt(s.page, point === "entry" ? "authentication" : point);
        if (point === "entry") assertCleared(s.page, [], `${label}, before the token arrives`);
        if (point !== "entry") {
          change();
          if (!silent) {
            assertCleared(s.page, [], `${label}, at once`);
            assert.equal(run.form.fields.certificate_pdf.value, "", `${label}: the chosen file is still held`);
          }
        }
        await run.finish();
        const after = AFTER[point];
        assert.equal(writes(s.page.calls).length, after.writes, `${label}: ${JSON.stringify(writes(s.page.calls))}`);
        assert.deepEqual(proofs(s.w), after.rows(c.owner), `${label}: rows`);
        assert.equal(s.w.bucket.store.size, point === "upload answer" ? 1 : 0, `${label}: stored files`);
        assertCleared(s.page, [], label);
      }
    }
  }
  // The badge form, one change per point.
  for (const [point, change] of [["entry", 2], ["authentication", 0], ["start answer", 1], ["upload answer", 2]] as const) {
    const [name, next] = changes(badgeCase)[change];
    const label = `F11 badge, ${name} at ${point}`;
    const s = await filled(badgeCase);
    if (point === "entry") s.page.changeSignIn(next, { silent: true });
    const run = await submitHeldAt(s.page, point);
    if (point !== "entry") s.page.changeSignIn(next, { silent: true });
    await run.finish();
    assert.equal(writes(s.page.calls).length, AFTER[point].writes, `${label}: ${JSON.stringify(writes(s.page.calls))}`);
    assert.deepEqual(proofs(s.w), AFTER[point].rows(badgeCase.owner), `${label}: rows`);
    assertCleared(s.page, [], label);
  }
  // The sign-in left, and the same one came back: the cleared form stays dead.
  {
    const s = await filled(takedownCase);
    const run = await submitHeldAt(s.page, "authentication");
    s.page.changeSignIn(null);
    s.page.changeSignIn({ session: "s", user: takedownCase.owner }, { silent: true });
    await run.finish();
    assert.deepEqual(writes(s.page.calls), [], "F11 sign-in back again: the old form sent something");
  }
}

// A newer page is already rendered when the held step ends: nothing more is sent and that page is left alone.
async function newerPage() {
  const unchanged = async (page: Page, finish: () => Promise<void>, sent: number, label: string) => {
    const form = page.form;
    const html = page.html();
    const history = page.history();
    assert.ok(form, `${label}: a newer form is shown`);
    await finish();
    assert.equal(writes(page.calls).length, sent, `${label}: ${JSON.stringify(writes(page.calls))}`);
    assert.ok(page.form === form, `${label}: the newer page was rendered over`);
    assert.equal(page.html(), html, label);
    assert.equal(page.history(), history, label);
    assert.equal(form.fields.status.textContent, "", `${label}: a message on the newer page`);
  };
  for (const point of ["authentication", "start answer"] as const) {
    // Another account's page.
    {
      const s = await filled(takedownCase);
      const run = await submitHeldAt(s.page, point);
      s.page.setUser(takedownCase.other);
      s.page.changeSignIn({ session: "s2", user: takedownCase.other }, { silent: true });
      await s.page.refresh();
      await unchanged(s.page, run.finish, AFTER[point].writes, `F11 next account's page, ${point}`);
    }
    // The same account, refreshed.
    {
      const s = await filled(takedownCase);
      const run = await submitHeldAt(s.page, point);
      await s.page.refresh();
      await unchanged(s.page, run.finish, AFTER[point].writes, `F11 same account refreshed, ${point}`);
    }
    // The same account, re-rendered by a tab click.
    {
      const s = await filled(takedownCase);
      const run = await submitHeldAt(s.page, point);
      await s.page.tab("listing");
      await unchanged(s.page, run.finish, AFTER[point].writes, `F11 same account re-rendered, ${point}`);
    }
    // The same page with a refresh begun and not finished.
    {
      const s = await filled(takedownCase);
      const run = await submitHeldAt(s.page, point);
      const read = holdFirst((url) => url.pathname === "/profile-data");
      s.page.gate.hold = read.gate;
      const refreshing = s.page.refresh();
      await settle();
      await run.finish();
      assert.equal(writes(s.page.calls).length, AFTER[point].writes, `F11 refresh under way, ${point}: ${JSON.stringify(writes(s.page.calls))}`);
      read.release();
      await refreshing;
    }
  }
  // Another target chosen while the sign-in token was being fetched.
  {
    const s = await filled(badgeCase);
    const run = await submitHeldAt(s.page, "authentication");
    await s.page.pick("merek-ditahan");
    await run.finish();
    assert.deepEqual(writes(s.page.calls), [], "F11 target changed: the old choice was submitted");
  }
}

const isLookup = (url: URL) => url.pathname === "/trademark-proof" && url.searchParams.has("limit");
const DAILY_LIMIT_MSG = "Batas harian pemeriksaan bukti merek tercapai. Silakan coba lagi besok.";

// An accepted start that the listing change interrupted: the applicant can get back to that revision.
async function interruptedStart() {
  const c = badgeCase;
  const listings = { first: "kopi-sintetis", second: "merek-ditahan" };
  const chosenFor = (page: Page, reg: string) => {
    const f = page.form.fields;
    f.claimed_registration_number.value = reg;
    f.claimed_class.value = "43";
    f.certificate_pdf.files = [{ name: "cert.pdf", bytes: budiCert() }];
    f.certificate_pdf.value = "cert.pdf";
  };
  const chosen = (page: Page) => chosenFor(page, "IDM000123456");
  const resumeId = (page: Page) => page.form.getAttribute("data-resume-proof-id") || "";
  const startsSent = (page: Page) => page.calls.filter((call) => call === "/trademark-proof").length;
  const uploadsSent = (page: Page) => page.calls.filter((call) => call.includes("action=upload_"));
  const refusal = (page: Page) => page.form.querySelector("[data-proof-refusal]");
  const proofRowCount = (page: Page, id: string) => page.history().split(`data-proof-row="${id}"`).length - 1;
  const targetRows = (w: World, tc: Case, slug: string) => w.rows(
    "SELECT id, state FROM brand_proofs WHERE requester_user_id = ? AND purpose = ? AND target_slug = ? ORDER BY created_at, id",
    tc.owner, tc.purpose, slug,
  ).map((r) => ({ id: r.id as string, state: r.state as string }));
  const assertQuiet = (page: Page, label: string) => {
    assert.equal(page.form.fields.status.textContent, "", `${label}: the previous listing's progress is shown`);
    assert.equal(page.form.fields.certificate_pdf.value, "", `${label}: the file is still chosen`);
    assert.equal(resumeId(page), "", `${label}: bound to a revision`);
    assert.equal(refusal(page).hidden, true, `${label}: a refusal is shown`);
    assert.deepEqual(uploadsSent(page), [], `${label}: a file was sent`);
  };
  // Choosing the file again uploads it once, to the revision the one accepted start created.
  const resume = async (w: World, page: Page, id: string, label: string, tc: Case = c) => {
    const before = startsSent(page);
    assert.equal(resumeId(page), id, `${label}: the form is not bound to the started revision`);
    chosenFor(page, tc.purpose === "takedown" ? "IDM000999888" : "IDM000123456");
    assert.ok(await page.submit(), `${label}: submitted`);
    assert.equal(startsSent(page), before, `${label}: started again`);
    assert.deepEqual(uploadsSent(page), [`/trademark-proof?action=upload_certificate&proof_id=${id}`], label);
    assert.deepEqual(targetRows(w, tc, tc.slug), [{ id, state: "certificate_check" }], label);
  };
  const open = async () => {
    const w = await makeWorld();
    w.run("DELETE FROM legacy_declaration_holds");
    const page = await openProfile(w, c.owner, c.search);
    await page.pick(listings.first);
    chosen(page);
    return { w, page };
  };
  // Submits and holds the start: its answer (processed already), or the request before the route sees it.
  const interrupted = async (stage: "answer" | "request") => {
    const s = await open();
    const held = holdFirst(isStart);
    if (stage === "answer") s.page.gate.afterResponse = held.gate;
    else s.page.gate.hold = held.gate;
    const submitted = s.page.submit();
    await settle();
    assert.ok(held.taken, "the start is pending");
    return { ...s, async finish() { held.release(); await submitted; await settle(); } };
  };
  const startedId = (w: World) => w.one("SELECT id FROM brand_proofs").id as string;

  // ═══ Round 15: one revision per target (F11-A, F11-C, design-15) ═══
  const lookups = (page: Page, tc: Case) => {
    const query = tc.purpose === "takedown" ? `slug=${tc.slug}&` : "publication_id=pub_1&";
    return page.calls.filter((call) => call.startsWith(`/trademark-proof?${query}`)).length;
  };
  const reached = async (hold: { taken: boolean }, what: string) => {
    const deadline = Date.now() + 10000;
    while (!hold.taken && Date.now() < deadline) await settle();
    assert.ok(hold.taken, `${what}: the hold was not reached`);
  };
  // Holds the first matching reply and then loses it.
  const loseFirst = (match: (url: URL) => boolean) => {
    let fail!: () => void;
    const held = new Promise<void>((_, reject) => { fail = () => reject(new Error("synthetic lost reply")); });
    let taken = false;
    return {
      gate: (url: URL) => { if (taken || !match(url)) return null; taken = true; return held; },
      fail,
      get taken() { return taken; },
    };
  };
  const away = async (page: Page, tc: Case) => {
    if (tc.purpose === "badge") await page.pick(listings.second);
    else await page.tab("listing");
  };
  const back = async (page: Page, tc: Case) => {
    if (tc.purpose === "badge") await page.pick(listings.first);
  };
  const revisit = async (page: Page, tc: Case) => { await away(page, tc); await back(page, tc); };
  const opened = async (tc: Case, omit: boolean, prior: "none" | "started" | "awaiting") => {
    const w = await makeWorld();
    w.run("DELETE FROM legacy_declaration_holds");
    let id = "";
    let letter: Uint8Array = new Uint8Array();
    if (prior === "started") {
      const start = await startProof(w, tc.first);
      assert.equal(start.status, 201);
      id = start.json.proof.id;
    }
    if (prior === "awaiting") {
      const first = await toCertificateLease(w, tc.first);
      const cert = await certificateResult(w, first.lease);
      assert.equal((await w.worker(cert.body)).status, 200);
      id = first.proofId;
      letter = signLetter(cert.base, tc.purpose === "badge" ? "budi" : "asli");
    }
    const page = await openProfile(w, tc.owner, tc.search, (x: any) => { if (omit) x.brand_proofs = []; });
    await back(page, tc);
    const choose = () => {
      if (prior !== "awaiting") return chosenFor(page, tc.purpose === "takedown" ? "IDM000999888" : "IDM000123456");
      page.form.fields.signed_letter_pdf.files = [{ name: "signed.pdf", bytes: letter }];
      page.form.fields.signed_letter_pdf.value = "signed.pdf";
    };
    return { w, page, id, choose };
  };
  // The sent step is over: one history row in the stored stage, nothing to upload or download.
  const assertChecking = (w: World, page: Page, tc: Case, stage: string, label: string) => {
    const rows = targetRows(w, tc, tc.slug);
    assert.deepEqual(rows.map((r) => r.state), [stage], label);
    const id = rows[0].id;
    assert.equal(resumeId(page), "", `${label}: an upload is still offered`);
    assert.equal(page.form.getAttribute("data-resume-state"), "", label);
    assert.equal(proofRowCount(page, id), 1, `${label}: one history row`);
    assert.ok(page.history().includes(stage), `${label}: the stored stage is not shown`);
    assert.ok(!page.history().includes(`data-proof-download="${id}"`), `${label}: old letter download`);
    assert.ok(!page.history().includes(`data-proof-preview="${id}"`), `${label}: old preview`);
    assert.equal(page.history().split(`data-proof-cancel="${id}"`).length - 1, 1, `${label}: cancel stays`);
    assert.equal(page.history().split(`data-proof-replace="${id}"`).length - 1, 1, `${label}: replace stays`);
    assert.equal(page.form.fields.submit.disabled, true, `${label}: the form still submits`);
    assert.equal(uploadsSent(page).length, 1, `${label}: one upload`);
  };

  // A new certificate held before the handler; the read of the old stage arrives on either side of settlement.
  async function uploadOverlap() {
    for (const tc of [badgeCase, takedownCase]) {
      for (const omit of [false, true]) {
        for (const order of ["read-first", "settle-first"] as const) {
          const label = `F11-A ${tc.purpose} new certificate, omit=${omit}, ${order}`;
          const s = await opened(tc, omit, "none");
          s.choose();
          const upload = holdFirst(isUpload);
          const read = holdFirst((url) => isLookup(url) && tc.matches(url));
          s.page.gate.hold = upload.gate;
          const sent = s.page.submit();
          try {
            await reached(upload, label);
            const id = targetRows(s.w, tc, tc.slug)[0].id;
            s.page.gate.afterResponse = read.gate;
            await revisit(s.page, tc);
            await reached(read, label);
            assert.equal(resumeId(s.page), "", `${label}: bound while the file is on its way`);
            assert.equal(s.page.form.fields.submit.disabled, true, `${label}: a second send is possible`);
            if (order === "read-first") { read.release(); await settle(); }
            upload.release();
            await sent;
            if (order === "settle-first") {
              read.release();
              await settle();
              assert.equal(resumeId(s.page), "", `${label}: the old read restored the sent step`);
              assert.ok(!s.page.history().includes(`>started<`) && !s.page.history().includes("Status: started"), label);
            }
            const before = lookups(s.page, tc);
            await revisit(s.page, tc);
            assertChecking(s.w, s.page, tc, "certificate_check", label);
            assert.equal(proofRowCount(s.page, id), 1, label);
            assert.equal(lookups(s.page, tc), before + 1, `${label}: one recovery read`);
            await revisit(s.page, tc);
            assert.equal(lookups(s.page, tc), before + 1, `${label}: a confirmed stage is read again`);
            assert.equal(startsSent(s.page), 1, label);
          } finally { upload.release(); read.release(); }
        }
      }
    }
  }

  // Resumed from the profile or a lookup: the certificate reply is held after commit, the letter reply is lost.
  async function uploadResumed() {
    for (const tc of [badgeCase, takedownCase]) {
      for (const omit of [false, true]) {
        for (const [prior, stage, isSend] of [["started", "certificate_check", isUpload], ["awaiting", "letter_check", isLetterUpload]] as const) {
          for (const reply of ["held away", "lost here", "lost away"] as const) {
            const label = `F11-A ${tc.purpose} resumed to ${stage}, omit=${omit}, ${reply}`;
            const s = await opened(tc, omit, prior);
            assert.equal(resumeId(s.page), s.id, `${label}: bound`);
            s.choose();
            const held = holdFirst(isSend);
            const lost = loseFirst(isSend);
            s.page.gate.afterResponse = reply === "held away" ? held.gate : lost.gate;
            const before = lookups(s.page, tc);
            const sent = s.page.submit();
            try {
              await reached(reply === "held away" ? held : lost, label);
              if (reply !== "lost here") await away(s.page, tc);
              // Another listing's history must not offer the sent step either.
              if (tc.purpose === "badge" && reply !== "lost here") {
                assert.ok(!s.page.history().includes(`data-proof-download="${s.id}"`), `${label}: offered elsewhere`);
                assert.ok(!s.page.history().includes("Status: started") && !s.page.history().includes("Status: awaiting_signature"), label);
              }
              if (reply === "held away") held.release();
              else lost.fail();
              await sent;
              if (reply === "lost here") {
                assert.equal(resumeId(s.page), "", `${label}: still bound after a lost reply`);
                assert.ok(!s.page.history().includes(`data-proof-download="${s.id}"`), `${label}: old download`);
                assert.equal(refusal(s.page).hidden, false, `${label}: no retry and rules links`);
                assert.equal(s.page.form.fields.submit.disabled, true, `${label}: the file can be sent again`);
              }
              if (tc.purpose === "badge" && reply === "lost here") await away(s.page, tc);
              await (tc.purpose === "badge" ? back(s.page, tc) : s.page.tab("listing"));
              assertChecking(s.w, s.page, tc, stage, label);
              assert.equal(lookups(s.page, tc), before + 1, `${label}: one recovery read`);
              await revisit(s.page, tc);
              assert.equal(lookups(s.page, tc), before + 1, `${label}: read again`);
              assert.equal(startsSent(s.page), 0, `${label}: started`);
              assert.equal(refusal(s.page).hidden, true, `${label}: links stay after the answer`);
            } finally { held.release(); }
          }
        }
      }
    }
  }

  // A later stage read before the reply is lost is kept.
  async function progressThenLost() {
    for (const tc of [badgeCase, takedownCase]) {
      const label = `F11-A ${tc.purpose}, progress read before a lost reply`;
      const s = await opened(tc, false, "none");
      s.choose();
      const lost = loseFirst(isUpload);
      s.page.gate.afterResponse = lost.gate;
      const sent = s.page.submit();
      await reached(lost, label);
      await revisit(s.page, tc);
      assertChecking(s.w, s.page, tc, "certificate_check", `${label}, while pending`);
      const before = lookups(s.page, tc);
      lost.fail();
      await sent;
      await revisit(s.page, tc);
      assertChecking(s.w, s.page, tc, "certificate_check", label);
      assert.equal(lookups(s.page, tc), before, `${label}: read again`);
    }
  }

  // An uncertain send stays blocked until a read sent after it confirms the same step.
  async function uncertainSend() {
    const page200 = (items: unknown[]) => new Response(JSON.stringify({ success: true, items }), { status: 200 });
    for (const tc of [badgeCase, takedownCase]) {
      const label = `F11-A ${tc.purpose}, request lost before the server had it`;
      const s = await opened(tc, false, "started");
      s.choose();
      s.page.gate.hold = (url) => (isUpload(url) ? Promise.reject(new Error("synthetic network failure")) : null);
      await s.page.submit();
      s.page.gate.hold = null;
      assert.equal(stateOfProof(s.w, s.id), "started", label);
      const other = { id: "bp_successor", purpose: tc.purpose, state: "started", slug: tc.slug };
      for (const [name, answer] of [
        ["failed read", () => new Response("{}", { status: 500 })],
        ["empty page", () => page200([])],
        ["successor alone", () => page200([other])],
      ] as const) {
        s.page.gate.rewrite = (url) => (isLookup(url) ? answer() : undefined);
        const before = lookups(s.page, tc);
        await revisit(s.page, tc);
        assert.equal(lookups(s.page, tc), before + 1, `${label}, ${name}: read`);
        assert.equal(resumeId(s.page), "", `${label}, ${name}: bound`);
        assert.equal(s.page.form.fields.submit.disabled, true, `${label}, ${name}: submits`);
        assert.equal(refusal(s.page).hidden, false, `${label}, ${name}: no retry and rules links`);
        assert.equal(proofRowCount(s.page, s.id), 1, `${label}, ${name}: the known work is gone`);
        assert.ok(s.page.history().includes(`data-proof-cancel="${s.id}"`), `${label}, ${name}: no cancel`);
      }
      s.page.gate.rewrite = null;
      await revisit(s.page, tc);
      assert.equal(resumeId(s.page), s.id, `${label}: the same step is offered again`);
      assert.equal(refusal(s.page).hidden, true, label);
      s.choose();
      assert.ok(await s.page.submit(), label);
      assert.equal(startsSent(s.page), 0, label);
      assert.deepEqual(targetRows(s.w, tc, tc.slug), [{ id: s.id, state: "certificate_check" }], label);
    }
    // An accepted reply that does not name the revision confirms nothing.
    for (const tc of [badgeCase, takedownCase]) {
      const label = `F11-A ${tc.purpose}, ambiguous accepted reply`;
      const s = await opened(tc, false, "started");
      s.choose();
      s.page.gate.rewrite = (url) => (isUpload(url) ? new Response(JSON.stringify({ success: true }), { status: 202 }) : undefined);
      await s.page.submit();
      assert.equal(resumeId(s.page), "", label);
      assert.equal(refusal(s.page).hidden, false, label);
      assert.equal(s.page.calls.filter((call) => call === "/profile-data").length, 1, `${label}: refreshed as success`);
      s.page.gate.rewrite = null;
      await revisit(s.page, tc);
      assertChecking(s.w, s.page, tc, "certificate_check", label);
    }
  }

  // A worker's negative decision stays in history and does not hide the next revision.
  async function closedPredecessor() {
    for (const tc of [badgeCase, takedownCase]) {
      const label = `F11-C ${tc.purpose}`;
      const w = await makeWorld();
      w.run("DELETE FROM legacy_declaration_holds");
      const first = await toCertificateLease(w, tc.first);
      const input = (await fetchInput(w, first.lease)).json;
      const decided = await w.worker({
        action: "submit_lease_result", proof_id: first.proofId, lease_token: first.lease.lease_token,
        stage: "certificate_check", ok: false, reason_code: "pdf_unsigned", operation_id: input.operation_id,
      });
      assert.equal(decided.status, 200, `${label}: ${JSON.stringify(decided.json)}`);
      assert.equal(stateOfProof(w, first.proofId), "unverified", label);
      const page = await openProfile(w, tc.owner, tc.search);
      await back(page, tc);
      chosenFor(page, tc.purpose === "takedown" ? "IDM000999888" : "IDM000123456");
      const start = holdFirst(isStart);
      page.gate.afterResponse = start.gate;
      const sent = page.submit();
      try {
        await reached(start, label);
        await away(page, tc);
      } finally { start.release(); }
      await sent;
      await back(page, tc);
      const fresh = targetRows(w, tc, tc.slug).find((r) => r.state === "started")!;
      assert.ok(fresh, label);
      assert.ok(page.history().includes(`data-proof-reason="pdf_unsigned"`), `${label}: the old reason is gone`);
      assert.equal(resumeId(page), fresh.id, `${label}: the new revision is not bound`);
      assert.equal(proofRowCount(page, fresh.id), 1, label);
      assert.deepEqual(uploadsSent(page), [], label);
      await revisit(page, tc);
      chosenFor(page, tc.purpose === "takedown" ? "IDM000999888" : "IDM000123456");
      assert.ok(await page.submit(), label);
      assert.equal(startsSent(page), 1, `${label}: started again`);
      assert.deepEqual(uploadsSent(page), [`/trademark-proof?action=upload_certificate&proof_id=${fresh.id}`], label);
      assert.equal(stateOfProof(w, fresh.id), "certificate_check", label);
    }
  }

  // Every state of migration 0061, alone and beside each open state; then answers that must prove nothing.
  async function lookupDecoding() {
    const OPEN = ["started", "certificate_check", "awaiting_signature", "letter_check"];
    const CLOSED = ["granted", "hidden", "unverified", "cancelled", "superseded", "expired", "withdrawn", "invalidated", "erased"];
    const sql = readFileSync(path.join(APP_DIR, "migrations", "0061_brand_proofs.sql"), "utf8");
    const check = /state TEXT NOT NULL CHECK \(state IN \(([\s\S]*?)\)\)/.exec(sql)![1];
    const schema = [...check.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort();
    assert.deepEqual([...OPEN, ...CLOSED].sort(), schema, "F11-C: the tested states are the schema's");
    for (const tc of [badgeCase, takedownCase]) {
      const w = await makeWorld();
      w.run("DELETE FROM legacy_declaration_holds");
      let answer: () => Response = () => new Response("{}", { status: 500 });
      const search = tc.purpose === "badge" ? "?listing=fr_1" : tc.search;
      const page = await openProfile(w, tc.owner, search, (x: any) => { x.brand_proofs = []; }, {
        rewrite: (url) => (isLookup(url) && tc.matches(url) ? answer() : undefined),
      });
      assert.deepEqual(page.proofStates.sort(), schema, "F11-C: the page decodes exactly the schema's states");
      const ids = tc.purpose === "badge" ? { publication_id: "pub_1", franchise_id: "fr_1" } : {};
      const row = (id: string, state: unknown, extra: Record<string, unknown> = {}) =>
        ({ id, purpose: tc.purpose, state, slug: tc.slug, ...ids, ...extra });
      const reply = (items: unknown[]) => () => new Response(JSON.stringify({ success: true, items }), { status: 200 });
      for (const closed of CLOSED) {
        for (const open of [null, ...OPEN]) {
          for (const openFirst of open ? [true, false] : [false]) {
            const label = `F11-C ${tc.purpose}, ${closed} with ${open}${openFirst ? " first" : ""}`;
            const items = open ? (openFirst ? [row("bp_open", open), row("bp_closed", closed)] : [row("bp_closed", closed), row("bp_open", open)]) : [row("bp_closed", closed)];
            answer = reply(items);
            await page.refresh();
            const bound = open === "started" || open === "awaiting_signature" ? "bp_open" : "";
            assert.equal(resumeId(page), bound, label);
            assert.equal(proofRowCount(page, "bp_closed"), 1, `${label}: history`);
            assert.equal(proofRowCount(page, "bp_open"), open ? 1 : 0, `${label}: history`);
            assert.equal(page.form.fields.submit.disabled, open === "certificate_check" || open === "letter_check", label);
            assert.ok(!page.history().includes(`data-proof-cancel="bp_closed"`), label);
          }
        }
      }
      // A rename retires revisions, so a closed one may carry the former slug.
      if (tc.purpose === "badge") {
        answer = reply([row("bp_open", "started"), row("bp_closed", "invalidated", { slug: "nama-lama" })]);
        await page.refresh();
        assert.equal(resumeId(page), "bp_open", "F11-C: a renamed closed revision vetoes the open one");
      }
      const bad: Array<[string, () => Response]> = [
        ...["rejected", "certificate_check_pending", "letter_check_pending", " started ", "Started", "", 7, null, undefined]
          .map((state): [string, () => Response] => [`state ${JSON.stringify(state)}`, reply([row("bp_open", state)])]),
        ["not JSON", () => new Response("{not json", { status: 200 })],
        ["not successful", () => new Response(JSON.stringify({ success: false, items: [] }), { status: 200 })],
        ["no list", () => new Response(JSON.stringify({ success: true }), { status: 200 })],
        ["row is null", reply([null])],
        ["blank ID", reply([row(" ", "started")])],
        ["padded ID", reply([row("bp_open ", "started")])],
        ["slug names disagree", reply([row("bp_open", "started", { target_slug: "lain" })])],
        ["open under another slug", reply([row("bp_open", "started", tc.purpose === "badge" ? { slug: "lain" } : { slug: "lain", target_slug: tc.slug })])],
        ["two open IDs", reply([row("bp_open", "started"), row("bp_two", "certificate_check")])],
        ["two versions of one ID", reply([row("bp_open", "started"), row("bp_open", "cancelled")])],
      ];
      await page.refresh();
      answer = () => new Response("{}", { status: 500 });
      await page.refresh();
      for (const [name, response] of bad) {
        const label = `F11-C ${tc.purpose}, invalid: ${name}`;
        answer = response;
        const before = lookups(page, tc);
        await revisit(page, tc);
        assert.equal(lookups(page, tc), before + 1, `${label}: an invalid answer was cached`);
        assert.equal(resumeId(page), "", label);
        assert.equal(proofRowCount(page, "bp_open"), 0, label);
      }
      answer = reply([row("bp_open", "started")]);
      await revisit(page, tc);
      assert.equal(resumeId(page), "bp_open", `F11-C ${tc.purpose}: a valid answer recovers`);
    }
  }

  // The choice is checked again after authentication: a revision that turned up meanwhile stops the send.
  async function changedWhileAuthenticating() {
    const label = "F11 design-15, revision found during authentication";
    const w = await makeWorld();
    w.run("DELETE FROM legacy_declaration_holds");
    const id = (await startProof(w, {})).json.proof.id;
    const lookup = holdFirst((url) => isLookup(url) && c.matches(url));
    const page = await openProfile(w, c.owner, c.search, (x: any) => { x.brand_proofs = []; });
    page.gate.afterResponse = lookup.gate;
    await page.pick(listings.first);
    await reached(lookup, label);
    chosen(page);
    const release = holdAuth(page);
    const sent = page.submit();
    await settle();
    lookup.release();
    await settle();
    release();
    await sent;
    assert.deepEqual(writes(page.calls), [], `${label}: sent`);
    assert.equal(resumeId(page), id, `${label}: the current choice is not shown`);
    assert.ok(await page.submit(), label);
    assert.deepEqual(uploadsSent(page), [`/trademark-proof?action=upload_certificate&proof_id=${id}`], label);
  }

  for (const block of [closedPredecessor, uploadOverlap, uploadResumed, progressThenLost, uncertainSend, lookupDecoding, changedWhileAuthenticating]) {
    await block();
  }

  // ═══ Round 16: only a refused file releases a send (F11-A), strict start answer, request deadlines ═══
  const UNCONFIRMED_UPLOAD = 'Status unggahan belum pasti. Tekan "Coba lagi" untuk memeriksa.';
  const UNCONFIRMED_START = 'Status permintaan belum pasti. Tekan "Coba lagi" untuk memeriksa.';
  const statusText = (page: Page) => page.form.fields.status.textContent as string;
  const expireCapacity = (w: World) => w.run("UPDATE brand_proof_control SET capacity_confirmed_until=NULL");
  const restoreCapacity = (w: World) => w.run("UPDATE brand_proof_control SET capacity_confirmed_until='2099-01-01 00:00:00'");
  // Nothing of the sent step is offered, and retry and rules stay on screen.
  const assertUnconfirmed = (page: Page, label: string) => {
    assert.equal(resumeId(page), "", `${label}: the sent step is offered`);
    assert.equal(page.form.fields.submit.disabled, true, `${label}: the file can be sent again`);
    assert.equal(refusal(page).hidden, false, `${label}: no retry and rules links`);
  };
  const signalFor = (page: Page, match: (url: URL) => boolean) => {
    const sent = page.signals.filter((entry: { target: URL }) => match(entry.target));
    assert.ok(sent.length, "the request carries no abort signal");
    return sent[sent.length - 1].signal as AbortSignal;
  };

  // Another tab gets the same file in, capacity expires, then this request is refused before the stage check.
  async function capacityRefusalStaysOpen() {
    for (const tc of [badgeCase, takedownCase]) {
      for (const prior of ["none", "started", "awaiting"] as const) {
        for (const omit of [false, true]) {
          const label = `F11-A ${tc.purpose} capacity refusal, ${prior}, omit=${omit}`;
          const s = await opened(tc, omit, prior);
          s.choose();
          const letter = prior === "awaiting";
          const match = letter ? isLetterUpload : isUpload;
          const held = holdFirst(match);
          s.page.gate.hold = held.gate;
          let code = "";
          s.page.gate.rewrite = async (url, res) => {
            if (match(url)) code = (await res.clone().json()).error;
            return undefined;
          };
          const sent = s.page.submit();
          try {
            await reached(held, label);
            const id = targetRows(s.w, tc, tc.slug)[0].id;
            const file = s.page.form.fields[letter ? "signed_letter_pdf" : "certificate_pdf"].files[0];
            const role = letter ? "upload_signed_letter" : "upload_certificate";
            assert.equal((await s.w.upload(tc.owner, role, id, file.bytes)).status, 202, label);
            expireCapacity(s.w);
          } finally {
            held.release();
            await sent;
          }
          assert.equal(code, "CAPACITY_UNCONFIRMED", label);
          assertUnconfirmed(s.page, label);
          assert.match(statusText(s.page), /kapasitas harian belum dikonfirmasi/, label);
          restoreCapacity(s.w);
          const before = lookups(s.page, tc);
          await revisit(s.page, tc);
          assert.equal(lookups(s.page, tc), before + 1, `${label}: one recovery read`);
          assertChecking(s.w, s.page, tc, letter ? "letter_check" : "certificate_check", label);
          assert.equal(startsSent(s.page), prior === "none" ? 1 : 0, label);
        }
      }
    }
  }

  // Cancelled while the file is being stored, capacity expired before the commit.
  async function cancelledDuringPut() {
    for (const tc of [badgeCase, takedownCase]) {
      for (const prior of ["none", "awaiting"] as const) {
        for (const omit of [false, true]) {
          const label = `F11-A ${tc.purpose} cancelled during the put, ${prior}, omit=${omit}`;
          const s = await opened(tc, omit, prior);
          s.choose();
          let id = "";
          let code = "";
          s.page.gate.rewrite = async (url, res) => {
            if (isUpload(url) || isLetterUpload(url)) code = (await res.clone().json()).error;
            return undefined;
          };
          s.w.bucket.setPutHook(async () => {
            s.w.bucket.setPutHook(null);
            id = targetRows(s.w, tc, tc.slug)[0].id;
            await s.w.applicant(tc.owner, { action: "cancel", proof_id: id });
            expireCapacity(s.w);
          });
          await s.page.submit();
          assert.equal(code, "CAPACITY_UNCONFIRMED", label);
          assert.equal(stateOfProof(s.w, id), "cancelled", label);
          assertUnconfirmed(s.page, label);
          restoreCapacity(s.w);
          const before = lookups(s.page, tc);
          await revisit(s.page, tc);
          assert.equal(lookups(s.page, tc), before + 1, `${label}: one recovery read`);
          assert.equal(resumeId(s.page), "", label);
          assert.equal(proofRowCount(s.page, id), 1, label);
          assert.ok(s.page.history().includes("cancelled"), `${label}: the cancellation is not shown`);
          assert.equal(refusal(s.page).hidden, true, label);
          assert.equal(uploadsSent(s.page).length, 1, label);
        }
      }
    }
  }

  // The file arrived; an answer that does not plainly refuse the file must not offer the step again.
  async function ambiguousRefusals() {
    const bad = { success: false, error: "PDF_BAD_MAGIC" };
    const answers: Array<[string, number, Record<string, unknown>]> = [
      ["refusal with a queue acknowledgement", 400, { ...bad, queued: true, state: "certificate_check" }],
      ["refusal naming another revision", 400, { ...bad, proof_id: "bp_other" }],
      ["refusal naming a state", 400, { ...bad, state: "certificate_check" }],
      ["refusal saying queued false", 400, { ...bad, queued: false }],
      ["file refusal with the wrong status", 409, bad],
      ["success that is not false", 400, { ...bad, success: "false" }],
      ["policy changed", 409, { success: false, error: "POLICY_CHANGED" }],
      ["not the owner", 403, { success: false, error: "NOT_LISTING_OWNER" }],
      ["upload window over", 409, { success: false, error: "UPLOAD_DEADLINE_EXPIRED" }],
      ["daily limit", 429, { success: false, error: "ADMISSION_BUDGET_EXCEEDED", message: "Batas harian pemeriksaan bukti merek tercapai. Silakan coba lagi besok." }],
      ["upload interrupted", 400, { success: false, error: "UPLOAD_INTERRUPTED" }],
    ];
    for (const tc of [badgeCase, takedownCase]) {
      for (const [name, status, body] of answers) {
        const label = `F11-A ${tc.purpose}, ${name}`;
        const s = await opened(tc, false, "started");
        s.choose();
        s.page.gate.rewrite = (url) => (isUpload(url) ? new Response(JSON.stringify(body), { status }) : undefined);
        await s.page.submit();
        assertUnconfirmed(s.page, label);
        if (body.message) assert.equal(statusText(s.page), body.message, label);
        s.page.gate.rewrite = null;
        const before = lookups(s.page, tc);
        await revisit(s.page, tc);
        assert.equal(lookups(s.page, tc), before + 1, `${label}: one recovery read`);
        assertChecking(s.w, s.page, tc, "certificate_check", label);
      }
    }
  }

  // Control: a real refusal of the file itself allows a deliberate retry at once.
  async function refusedFileRetries() {
    for (const tc of [badgeCase, takedownCase]) {
      for (const prior of ["started", "awaiting"] as const) {
        const label = `F11-A ${tc.purpose} refused file, ${prior}`;
        const s = await opened(tc, false, prior);
        const field = prior === "awaiting" ? "signed_letter_pdf" : "certificate_pdf";
        s.choose();
        s.page.form.fields[field].files = [{ name: "bad.pdf", bytes: new Uint8Array([1, 2, 3]) }];
        await s.page.submit();
        assert.equal(resumeId(s.page), s.id, `${label}: the step is not offered again`);
        assert.equal(refusal(s.page).hidden, true, label);
        assert.equal(s.page.form.fields.submit.disabled, false, label);
        const before = lookups(s.page, tc);
        await revisit(s.page, tc);
        assert.equal(lookups(s.page, tc), before, `${label}: read again`);
        s.choose();
        assert.ok(await s.page.submit(), label);
        assert.equal(uploadsSent(s.page).length, 2, label);
        assert.equal(startsSent(s.page), 0, label);
        assert.equal(stateOfProof(s.w, s.id), prior === "awaiting" ? "letter_check" : "certificate_check", label);
      }
    }
  }

  // Only a 201 with success true is a start; anything else leaves the file unsent and the revision to be read.
  async function looseStartAnswers() {
    for (const tc of [badgeCase, takedownCase]) {
      for (const [name, status, patch] of [["status 200", 200, {}], ['success "false"', 201, { success: "false" }]] as const) {
        const label = `F11 ${tc.purpose} start answered with ${name}`;
        const s = await opened(tc, false, "none");
        s.choose();
        s.page.gate.rewrite = async (url, res) => (isStart(url)
          ? new Response(JSON.stringify({ ...(await res.clone().json()), ...patch }), { status }) : undefined);
        await s.page.submit();
        assert.deepEqual(uploadsSent(s.page), [], `${label}: a file was sent`);
        assert.equal(resumeId(s.page), "", label);
        assert.equal(refusal(s.page).hidden, false, `${label}: no retry and rules links`);
        s.page.gate.rewrite = null;
        const id = targetRows(s.w, tc, tc.slug)[0].id;
        await revisit(s.page, tc);
        await resume(s.w, s.page, id, label, tc);
        assert.equal(startsSent(s.page), 1, label);
      }
    }
  }

  // A send that is never answered ends, stays unconfirmed, and is never replayed.
  async function uploadDeadline() {
    for (const tc of [badgeCase, takedownCase]) {
      for (const mode of ["request held", "reply held", "body never ends"] as const) {
        const label = `F11 ${tc.purpose} upload deadline, ${mode}`;
        const s = await opened(tc, false, "started");
        s.choose();
        const held = holdFirst(isUpload);
        if (mode === "request held") s.page.gate.hold = held.gate;
        else if (mode === "reply held") s.page.gate.afterResponse = held.gate;
        else s.page.gate.rewrite = (url) => (isUpload(url) ? new Response(new ReadableStream({}), { status: 202 }) : undefined);
        const sent = s.page.submit();
        try {
          if (mode === "body never ends") await settle();
          else await reached(held, label);
          await s.page.expire(180000);
          await sent;
          assert.equal(statusText(s.page), UNCONFIRMED_UPLOAD, label);
          assertUnconfirmed(s.page, label);
          assert.equal(signalFor(s.page, isUpload).aborted, true, `${label}: the request is not cancelled`);
          s.page.gate.rewrite = null;
          await revisit(s.page, tc);
          if (mode === "request held") assert.equal(resumeId(s.page), s.id, `${label}: the same step is offered again`);
          else assertChecking(s.w, s.page, tc, "certificate_check", label);
          assert.equal(uploadsSent(s.page).length, 1, `${label}: replayed`);
        } finally { held.release(); }
        await settle();
        assert.equal(uploadsSent(s.page).length, 1, `${label}: replayed late`);
      }
    }
  }

  async function startDeadline() {
    for (const tc of [badgeCase, takedownCase]) {
      const label = `F11 ${tc.purpose} start deadline`;
      const s = await opened(tc, false, "none");
      s.choose();
      const held = holdFirst(isStart);
      s.page.gate.afterResponse = held.gate;
      const sent = s.page.submit();
      try {
        await reached(held, label);
        await s.page.expire(30000);
        await sent;
        assert.equal(statusText(s.page), UNCONFIRMED_START, label);
        assert.equal(refusal(s.page).hidden, false, `${label}: no retry and rules links`);
        assert.equal(signalFor(s.page, isStart).aborted, true, label);
        assert.deepEqual(uploadsSent(s.page), [], label);
        const id = targetRows(s.w, tc, tc.slug)[0].id;
        await revisit(s.page, tc);
        await resume(s.w, s.page, id, label, tc);
        assert.equal(startsSent(s.page), 1, `${label}: replayed`);
      } finally { held.release(); }
    }
  }

  async function lookupDeadline() {
    for (const tc of [badgeCase, takedownCase]) {
      const label = `F11 ${tc.purpose} lookup deadline`;
      const w = await makeWorld();
      w.run("DELETE FROM legacy_declaration_holds");
      const id = (await startProof(w, tc.first)).json.proof.id;
      const held = holdFirst((url) => isLookup(url) && tc.matches(url));
      const page = await openProfile(w, tc.owner, tc.search, (x: any) => { x.brand_proofs = []; }, { afterResponse: held.gate });
      try {
        await back(page, tc);
        await reached(held, label);
        await page.expire(20000);
        assert.equal(signalFor(page, isLookup).aborted, true, label);
      } finally { held.release(); }
      await settle();
      assert.equal(resumeId(page), "", `${label}: the abandoned answer was applied`);
      await revisit(page, tc);
      assert.equal(resumeId(page), id, `${label}: a later read does not recover`);
    }
  }

  for (const block of [
    capacityRefusalStaysOpen, cancelledDuringPut, ambiguousRefusals, refusedFileRetries, looseStartAnswers,
    uploadDeadline, startDeadline, lookupDeadline,
  ]) {
    await block();
  }

  // Round 12 design-12 acceptance: returning lookup held after route answers, released AFTER or BEFORE start settlement,
  // for both badge and takedown, with 0 and 1 earlier starts, and with initial empty lookup held or delivered normally.
  for (const tc of [badgeCase, takedownCase]) {
    const reg = tc.purpose === "takedown" ? "IDM000999888" : "IDM000123456";
    for (const priorStarts of [0, 1] as const) {
      for (const order of ["start-first", "lookup-first"] as const) {
        for (const holdInitial of [true, false] as const) {
          const label = `F11 R12 ${tc.purpose}, prior=${priorStarts}, ${order}, initial=${holdInitial ? "held" : "done"}`;
          const w = await makeWorld();
          w.run("DELETE FROM legacy_declaration_holds");
          let setupId: string | null = null;
          if (priorStarts === 1) {
            const setup = await startProof(w, tc.second);
            assert.equal(setup.status, 201, `${label}: setup start`);
            setupId = setup.json.proof.id as string;
          }
          const matchesTarget = (url: URL) => isLookup(url) && tc.matches(url);
          const initialLookup = holdFirst(matchesTarget);
          const preset = tc.purpose === "takedown" && holdInitial ? { afterResponse: initialLookup.gate } : {};
          const page = await openProfile(w, tc.owner, tc.search, () => {}, preset);
          if (tc.purpose === "badge") {
            if (holdInitial) page.gate.afterResponse = initialLookup.gate;
            await page.pick(listings.first);
          }
          if (holdInitial) assert.ok(initialLookup.taken, `${label}: initial lookup held`);
          chosenFor(page, reg);
          const startHold = holdFirst(isStart);
          page.gate.afterResponse = startHold.gate;
          const submitted = page.submit();
          await settle();
          assert.ok(startHold.taken, `${label}: start held after commit`);
          const created = targetRows(w, tc, tc.slug);
          assert.equal(created.length, 1, `${label}: one started row for target`);
          assert.equal(created[0].state, "started", `${label}: target row state`);
          const id = created[0].id;

          const returningLookup = holdFirst(matchesTarget);
          page.gate.afterResponse = returningLookup.gate;
          if (tc.purpose === "badge") {
            await page.pick(listings.second);
            if (holdInitial) {
              initialLookup.release();
              await settle();
            }
            await page.pick(listings.first);
          } else {
            await page.tab("listing");
            if (holdInitial) {
              initialLookup.release();
              await settle();
            }
          }
          await settle();
          assert.ok(returningLookup.taken, `${label}: returning lookup held after answer`);

          if (order === "start-first") {
            startHold.release();
            await submitted;
            await settle();
            returningLookup.release();
            await settle();
          } else {
            returningLookup.release();
            await settle();
            startHold.release();
            await submitted;
            await settle();
          }

          assert.equal(resumeId(page), id, `${label}: bound to stored ID`);
          assert.equal(proofRowCount(page, id), 1, `${label}: exactly one matching data-proof-row`);
          assert.equal(page.form.fields.status.textContent, "", `${label}: no old progress`);
          assert.equal(startsSent(page), 1, `${label}: one form start`);
          assert.deepEqual(uploadsSent(page), [], `${label}: zero unsolicited uploads`);

          await resume(w, page, id, label, tc);
          assert.equal(startsSent(page), 1, `${label}: still one form start`);
          assert.equal(proofRowCount(page, id), 1, `${label}: still one matching row`);
          if (setupId) {
            assert.equal(w.one("SELECT state FROM brand_proofs WHERE id = ?", setupId).state, "started", `${label}: setup row unchanged`);
          }
        }
      }
    }
  }

  // Overlapping empty read started during a pending start, delivered on either side of settlement: never cached as miss.
  for (const tc of [badgeCase, takedownCase]) {
    const reg = tc.purpose === "takedown" ? "IDM000999888" : "IDM000123456";
    for (const order of ["empty-first", "start-first"] as const) {
      const label = `F11 R12 ${tc.purpose}, overlapping empty read (${order})`;
      const w = await makeWorld();
      w.run("DELETE FROM legacy_declaration_holds");
      const page = await openProfile(w, tc.owner, tc.search);
      if (tc.purpose === "badge") await page.pick(listings.first);
      chosenFor(page, reg);
      const startHold = holdFirst(isStart);
      page.gate.hold = startHold.gate;
      const submitted = page.submit();
      await settle();
      assert.ok(startHold.taken, `${label}: start held before commit`);

      const emptyLookup = holdFirst((url) => isLookup(url) && tc.matches(url));
      page.gate.afterResponse = emptyLookup.gate;
      if (tc.purpose === "badge") {
        await page.pick(listings.second);
        await page.pick(listings.first);
      } else {
        await page.tab("listing");
      }
      await settle();
      assert.ok(emptyLookup.taken, `${label}: overlapping empty lookup held`);
      if (order === "empty-first") {
        emptyLookup.release();
        await settle();
        page.gate.afterResponse = null;
        startHold.release();
        await submitted;
        await settle();
      } else {
        page.gate.afterResponse = null;
        startHold.release();
        await submitted;
        await settle();
        emptyLookup.release();
        await settle();
      }
      assert.equal(resumeId(page), "", `${label}: not bound before re-read`);
      const id = targetRows(w, tc, tc.slug)[0].id;
      if (tc.purpose === "badge") {
        await page.pick(listings.second);
        await page.pick(listings.first);
      } else {
        await page.tab("listing");
      }
      assert.equal(resumeId(page), id, `${label}: empty read was not cached as miss`);
      assert.equal(proofRowCount(page, id), 1, `${label}: matching row shown on reselection`);
    }
  }

  // Forced retry while unbound with (409) and without (429) start allowance, including identical starting query.
  for (const tc of [badgeCase, takedownCase]) {
    const reg = tc.purpose === "takedown" ? "IDM000999888" : "IDM000123456";
    const identicalSearch = tc.purpose === "takedown" ? `?tab=summary&takedown=${tc.slug}` : `?tab=summary&listing=fr_1`;
    for (const priorStarts of [0, 1] as const) {
      for (const search of [tc.search, identicalSearch]) {
        const label = `F11 R12 forced retry ${tc.purpose}, prior=${priorStarts}, from ${search}`;
        const w = await makeWorld();
        w.run("DELETE FROM legacy_declaration_holds");
        if (priorStarts === 1) {
          assert.equal((await startProof(w, tc.second)).status, 201, `${label}: setup`);
        }
        const page = await openProfile(w, tc.owner, search);
        if (tc.purpose === "badge") await page.pick(listings.first);
        chosenFor(page, reg);
        const startHold = holdFirst(isStart);
        page.gate.hold = startHold.gate;
        const submitted = page.submit();
        await settle();
        assert.ok(startHold.taken, `${label}: start held before commit`);
        if (tc.purpose === "badge") {
          await page.pick(listings.second);
          await page.pick(listings.first);
        } else {
          await page.tab("listing");
        }
        startHold.release();
        await submitted;
        await settle();
        const id = targetRows(w, tc, tc.slug)[0].id;
        assert.equal(resumeId(page), "", `${label}: unbound before retry`);
        chosenFor(page, reg);
        await page.submit();
        if (priorStarts === 1) {
          assert.equal(page.form.fields.status.textContent, DAILY_LIMIT_MSG, `${label}: exact short daily-limit message`);
        } else {
          assert.match(page.form.fields.status.textContent, /belum selesai.*Coba lagi.*melanjutkan/, `${label}: 409 message`);
        }
        assert.equal(refusal(page).hidden, false, `${label}: recovery links visible`);
        const href = new URL(page.form.querySelector("[data-proof-retry]").getAttribute("href"), "http://x.test");
        assert.equal(href.hash, "#bukti-merek", label);
        assert.notEqual(href.search, search, `${label}: query changes so browser reloads`);
        assert.deepEqual(uploadsSent(page), [], `${label}: zero automatic uploads`);
        const fresh = await openProfile(w, tc.owner, href.search);
        assert.equal(resumeId(fresh), id, `${label}: link resumes same ID`);
        assert.deepEqual(uploadsSent(fresh), [], `${label}: zero automatic uploads on load`);
      }
    }
  }

  // Quota exhausted with NO target revision: refusal with short daily-limit message, zero target rows, no invented binding.
  for (const tc of [badgeCase, takedownCase]) {
    const reg = tc.purpose === "takedown" ? "IDM000999888" : "IDM000123456";
    const label = `F11 R12 quota exhausted, no target revision (${tc.purpose})`;
    const w = await makeWorld();
    w.run("DELETE FROM legacy_declaration_holds");
    assert.equal((await startProof(w, tc.second)).status, 201);
    assert.equal((await startProof(w, { user: tc.owner, purpose: tc.purpose as "badge" | "takedown", slug: "other-missing-dummy", reg })).status, 404);
    const today = new Date().toISOString().slice(0, 10);
    w.run("UPDATE brand_proof_quota_buckets SET starts_used = 2 WHERE bucket_key = ?", `account:${tc.owner}:${today}`);
    const page = await openProfile(w, tc.owner, tc.search);
    if (tc.purpose === "badge") await page.pick(listings.first);
    chosenFor(page, reg);
    await page.submit();
    assert.equal(page.form.fields.status.textContent, DAILY_LIMIT_MSG, `${label}: short daily-limit message`);
    assert.equal(refusal(page).hidden, false, `${label}: retry and rules links shown`);
    assert.equal(targetRows(w, tc, tc.slug).length, 0, `${label}: zero target rows`);
    assert.equal(resumeId(page), "", `${label}: no invented binding`);
    assert.deepEqual(uploadsSent(page), [], `${label}: zero uploads`);
  }

  // Malformed/conflicting lookup responses never establish absence or bind a bad row.
  {
    const label = "F11 R12 malformed or conflicting lookup rows";
    const w = await makeWorld();
    w.run("DELETE FROM legacy_declaration_holds");
    const page = await openProfile(w, c.owner, c.search);
    const realStart = await startProof(w, { slug: listings.first });
    assert.equal(realStart.status, 201);
    const realId = realStart.json.proof.id as string;
    let mode: "malformed" | "conflict-id" | "conflict-duplicate" | null = null;
    page.gate.rewrite = (url) => {
      if (!mode || !isLookup(url) || !c.matches(url)) return;
      const bad = mode;
      mode = null;
      if (bad === "malformed") {
        return new Response("{not json", { status: 200, headers: { "Content-Type": "application/json" } });
      }
      const row: Record<string, unknown> = {
        id: realId, purpose: "badge", state: "started", publication_id: "pub_1",
        target_slug: "kopi-sintetis", slug: "kopi-sintetis", franchise_id: "fr_1",
      };
      if (bad === "conflict-id") row.publication_id = "pub_other";
      const items = bad === "conflict-duplicate" ? [row, { ...row, id: `${realId}-other` }] : [row];
      return new Response(JSON.stringify({ success: true, items }), { status: 200, headers: { "Content-Type": "application/json" } });
    };
    for (const bad of ["malformed", "conflict-id", "conflict-duplicate"] as const) {
      mode = bad;
      await page.pick(listings.first);
      assert.equal(resumeId(page), "", `${label} (${bad}): leaves unbound`);
      assert.equal(page.history().includes(`data-proof-row="${realId}"`), false, `${label} (${bad}): binds a bad row`);
      await page.pick(listings.second);
    }
    await page.pick(listings.first);
    assert.equal(resumeId(page), realId, `${label}: bad answer was cached as miss`);
  }

  // Clearing the picker is a real target change: files, progress and refusal are cleared too.
  {
    const label = "F11 R12 clearing the listing";
    const w = await makeWorld();
    w.run("DELETE FROM legacy_declaration_holds");
    const page = await openProfile(w, c.owner, c.search);
    await page.pick(listings.first);
    page.form.fields.certificate_pdf.value = "picked.pdf";
    page.form.fields.certificate_pdf.files = [{ name: "picked.pdf", bytes: budiCert() }];
    page.form.fields.status.textContent = "old progress";
    page.form.querySelector("[data-proof-refusal]").hidden = false;
    await page.pick("");
    assert.equal(page.form.fields.certificate_pdf.value, "", `${label}: file stays chosen`);
    assert.equal(page.form.fields.status.textContent, "", `${label}: progress stays shown`);
    assert.equal(page.form.querySelector("[data-proof-refusal]").hidden, true, `${label}: refusal stays shown`);
    assert.equal(page.form.getAttribute("data-target-slug"), "", `${label}: old target stays remembered`);
    assert.equal(page.form.getAttribute("data-selected-slug"), "", `${label}: old target stays selected`);
  }

  // F11-A (round 13): accepted upload reply lost/late must not leave stale started binding.
  for (const tc of [badgeCase, takedownCase]) {
    for (const mode of ["away", "lost", "refused"] as const) {
      const w = await makeWorld();
      w.run("DELETE FROM legacy_declaration_holds");
      const p = await openProfile(w, tc.owner, tc.search);
      if (tc === badgeCase) await p.pick(listings.first);
      const reg = tc === badgeCase ? "IDM000123456" : "IDM000999888";
      chosenFor(p, reg);
      if (mode === "refused") {
        p.form.fields.certificate_pdf.files = [{ name: "bad.pdf", bytes: new Uint8Array([1]) }];
      }
      const h = holdFirst(isUpload);
      p.gate.afterResponse = mode === "lost"
        ? (u: URL) => (isUpload(u) ? Promise.reject(Error("lost")) : null)
        : h.gate;
      const sent = p.submit();
      await settle();
      const [row] = targetRows(w, tc, tc.slug);
      assert.equal(row.state, mode === "refused" ? "started" : "certificate_check");
      if (mode !== "lost") assert.ok(h.taken);
      if (mode === "away") {
        if (tc === badgeCase) await p.pick(listings.second);
        else await p.tab("summary");
      }
      h.release();
      await sent;
      p.gate.afterResponse = null;
      if (tc === badgeCase) {
        await p.pick(listings.second);
        await p.pick(listings.first);
      } else await p.tab("summary");
      assert.equal(startsSent(p), 1);
      assert.equal(uploadsSent(p).length, 1);
      assert.equal(resumeId(p), mode === "refused" ? row.id : "");
      assert.equal(proofRowCount(p, row.id), 1);
      if (mode !== "refused") assert.ok(p.history().includes("certificate_check"));
      else {
        chosenFor(p, reg);
        assert.ok(await p.submit());
        assert.equal(startsSent(p), 1);
        assert.equal(uploadsSent(p).length, 2);
        assert.deepEqual(targetRows(w, tc, tc.slug), [{ id: row.id, state: "certificate_check" }]);
      }
    }
  }

  // F11-B (round 13): replace cancellation must refresh authoritative history like cancel.
  for (const action of ["replace", "cancel"] as const) {
    for (const omit of [false, true]) {
      const w = await makeWorld();
      w.run("DELETE FROM legacy_declaration_holds");
      const id = (await startProof(w, {})).json.proof.id;
      const p = await openProfile(w, c.owner, c.search, (x: any) => { if (omit) x.brand_proofs = []; });
      await p.pick(listings.first);
      assert.equal(resumeId(p), id);
      const h = holdFirst(isStart); // both history POSTs use the bare route
      p.gate.afterResponse = h.gate;
      const clicked = p.click("data-proof-" + action, id);
      await settle();
      assert.ok(h.taken);
      assert.equal(targetRows(w, c, c.slug)[0].state, "cancelled");
      await p.pick(listings.second);
      const before = p.calls.length;
      h.release();
      await clicked;
      assert.equal(p.calls.slice(before).filter((u: string) => u === "/profile-data").length, 1);
      await p.pick(listings.first);
      assert.equal(resumeId(p), "");
      assert.ok(!p.history().includes('data-proof-replace="' + id + '"'));
      chosen(p);
      assert.ok(await p.submit());
      const fresh = targetRows(w, c, c.slug).filter((x: any) => x.state === "certificate_check");
      assert.equal(fresh.length, 1);
      assert.notEqual(fresh[0].id, id);
      assert.deepEqual(uploadsSent(p), ["/trademark-proof?action=upload_certificate&proof_id=" + fresh[0].id]);
    }
  }
  // Older start finishing after a newer start does not re-enable the newer submission or strand a returning form.
  {
    const label = "F11 R12 submit button availability across targets";
    const w = await makeWorld();
    w.run("DELETE FROM legacy_declaration_holds");
    const page = await openProfile(w, c.owner, c.search);
    await page.pick(listings.first);
    chosen(page);
    const firstHold = holdFirst(isStart);
    page.gate.hold = firstHold.gate;
    const firstSub = page.submit();
    await settle();
    assert.equal(page.form.fields.submit.disabled, true, `${label}: disabled while first submit busy`);
    await page.pick(listings.second);
    assert.equal(page.form.fields.submit.disabled, false, `${label}: enabled on second target`);
    chosen(page);
    const secondHold = holdFirst(isStart);
    page.gate.hold = secondHold.gate;
    const secondSub = page.submit();
    await settle();
    assert.equal(page.form.fields.submit.disabled, true, `${label}: disabled while second submit busy`);
    firstHold.release();
    await firstSub;
    await settle();
    assert.equal(page.form.fields.submit.disabled, true, `${label}: old finally did not enable newer submit`);
    secondHold.release();
    await secondSub;
    await settle();
    // The accepted file is now being checked, so this listing offers no new send (design-15).
    assert.equal(page.form.fields.submit.disabled, true, `${label}: a checking revision can be sent again`);
    await page.pick("");
    assert.equal(page.form.fields.submit.disabled, false, `${label}: re-enabled away from the checking revision`);
  }

  // Another listing chosen, the start settles, then the first listing is chosen again.
  {
    const label = "F11 interrupted start, back after the answer";
    const s = await interrupted("answer");
    await s.page.pick(listings.second);
    assertQuiet(s.page, `${label}: second listing, before the answer`);
    await s.finish();
    assertQuiet(s.page, `${label}: second listing`);
    assert.deepEqual(proofs(s.w), [{ user: c.owner, state: "started" }], label);
    await s.page.pick(listings.first);
    await resume(s.w, s.page, startedId(s.w), label);
  }
  // Back on the first listing while the answer is still held.
  {
    const label = "F11 interrupted start, back before the answer";
    const s = await interrupted("answer");
    await s.page.pick(listings.second);
    await s.page.pick(listings.first);
    assert.equal(resumeId(s.page), startedId(s.w), `${label}: bound at once`);
    await s.finish();
    assert.equal(s.page.form.fields.status.textContent, "", `${label}: old progress`);
    assert.deepEqual(uploadsSent(s.page), [], `${label}: sent by the old handler`);
    await resume(s.w, s.page, startedId(s.w), label);
  }
  // Back before the server had the start: the empty answer to that lookup is dropped when the start settles.
  {
    const label = "F11 interrupted start, back before the start arrived";
    const s = await interrupted("request");
    await s.page.pick(listings.second);
    await s.page.pick(listings.first);
    assert.equal(resumeId(s.page), "", `${label}: nothing to bind yet`);
    await s.finish();
    await s.page.pick(listings.second);
    await s.page.pick(listings.first);
    await resume(s.w, s.page, startedId(s.w), label);
  }
  // The same, but the applicant submits again at once: the refusal carries a link that resumes.
  for (const search of [c.search, "?tab=summary&listing=fr_1"]) {
    const label = `F11 interrupted start, conflict, from ${search}`;
    const s = await interrupted("request");
    await s.page.pick(listings.second);
    await s.page.pick(listings.first);
    await s.finish();
    s.page.search(search);
    chosen(s.page);
    await s.page.submit();
    assert.match(s.page.form.fields.status.textContent, /belum selesai.*Coba lagi.*melanjutkan/, `${label}: message`);
    assert.equal(refusal(s.page).hidden, false, `${label}: no repair link`);
    const href = new URL(s.page.form.querySelector("[data-proof-retry]").getAttribute("href"), "http://x.test");
    assert.equal(href.hash, "#bukti-merek");
    assert.notEqual(href.search, search, `${label}: the link only scrolls, it does not reload`);
    assert.deepEqual(uploadsSent(s.page), [], `${label}: a file was sent`);
    const fresh = await openProfile(s.w, c.owner, href.search);
    await resume(s.w, fresh, startedId(s.w), `${label}, link followed`);
    // And the refusal is not carried to another listing.
    await s.page.pick(listings.second);
    assertQuiet(s.page, `${label}, another listing`);
  }
  // A lookup asked before the start and answered after it does not come back as the cached answer.
  {
    const label = "F11 interrupted start, older lookup still in flight";
    const w = await makeWorld();
    w.run("DELETE FROM legacy_declaration_holds");
    const page = await openProfile(w, c.owner, c.search);
    const lookup = holdFirst((url) => url.searchParams.has("limit"));
    page.gate.afterResponse = lookup.gate;
    await page.pick(listings.first);
    assert.ok(lookup.taken, `${label}: pending`);
    chosen(page);
    // Not a PDF: the start is accepted and the upload refused, so no refresh follows.
    page.form.fields.certificate_pdf.files = [{ name: "cert.pdf", bytes: new TextEncoder().encode("not a certificate") }];
    await page.submit();
    lookup.release();
    await settle();
    assert.deepEqual(proofs(w), [{ user: c.owner, state: "started" }], label);
    await page.pick(listings.second);
    await page.pick(listings.first);
    assert.equal(resumeId(page), startedId(w), `${label}: the old empty answer was cached`);
  }
  // A start that fails in transit, after the server had it: the next selection still finds the revision.
  {
    const label = "F11 interrupted start, answer lost";
    const s = await open();
    s.page.gate.afterResponse = (url) => (isStart(url) ? Promise.reject(new Error("synthetic network failure")) : null);
    await s.page.submit();
    s.page.gate.afterResponse = null;
    await s.page.pick(listings.second);
    await s.page.pick(listings.first);
    assert.equal(resumeId(s.page), startedId(s.w), label);
  }
  // A failure that arrives after another listing was chosen is not reported under it.
  {
    const s = await open();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    s.page.gate.hold = (url) => (isStart(url) ? held.then(() => { throw new Error("synthetic network failure"); }) : null);
    const submitted = s.page.submit();
    await settle();
    await s.page.pick(listings.second);
    release();
    await submitted;
    await settle();
    assert.equal(s.page.form.fields.status.textContent, "", "F11: the other listing shows the failure of the first");
  }
  // A tab switch instead of a listing change, on the complaint form, which has no listing to choose.
  {
    const label = "F11 interrupted complaint, tab switched";
    const s = await filled(takedownCase);
    const run = await submitHeldAt(s.page, "start answer");
    await s.page.tab("listing");
    assert.equal(resumeId(s.page), startedId(s.w), `${label}: bound on the redrawn form`);
    await run.finish();
    assert.deepEqual(uploadsSent(s.page), [], label);
  }
}

// A request that fails for a stale form: the old page goes, and nothing is written on a newer one.
async function staleErrors() {
  const failing = (page: Page, match: (url: URL) => boolean, before: () => void = () => {}) => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    page.gate.hold = (url) => (match(url) ? held.then(() => { before(); throw new Error("synthetic network failure"); }) : null);
    return release;
  };
  // Unchanged account: the failure is reported on the form.
  {
    const s = await filled(takedownCase);
    const release = failing(s.page, isStart);
    const submitted = s.page.submit();
    await settle();
    release();
    await submitted;
    assert.equal(s.page.form.fields.status.textContent, "synthetic network failure", "F11 control: the error is shown");
  }
  // Silent change: the old page is removed although the request failed.
  {
    const s = await filled(takedownCase);
    const release = failing(s.page, isStart);
    const submitted = s.page.submit();
    await settle();
    s.page.changeSignIn(null, { silent: true });
    release();
    await submitted;
    await settle();
    assertCleared(s.page, [], "F11 failed start after sign-out");
  }
  // Newer page: no message on it.
  {
    const s = await filled(takedownCase);
    const form = s.page.form;
    const release = failing(s.page, isStart);
    const submitted = s.page.submit();
    await settle();
    await s.page.refresh();
    release();
    await submitted;
    await settle();
    assert.equal(s.page.form.fields.status.textContent, "", "F11 failed start: message on the newer page");
    assert.ok(s.page.form !== form);
  }
}

// Another action has begun a refresh and the page has not been redrawn yet: a held letter is already stale.
async function refreshUnderWay() {
  for (const c of [badgeCase, takedownCase]) {
    for (const refreshing of [false, true]) {
      const label = `F11 ${c.purpose} letter, ${refreshing ? "a refresh under way" : "nothing else going on"}`;
      const w = await makeWorld();
      w.run("DELETE FROM legacy_declaration_holds");
      const first = await toCertificateLease(w, c.first);
      const cert = await certificateResult(w, first.lease);
      const second = await startProof(w, c.second);
      assert.equal(second.status, 201);
      assert.equal((await w.worker(cert.body)).status, 200);
      const page = await openProfile(w, c.owner, c.search);
      if (c.purpose === "badge") await page.pick("kopi-sintetis");
      const answer = holdFirst(isLetter);
      page.gate.afterResponse = answer.gate;
      const clicked = page.click("data-proof-download", first.proofId);
      await settle();
      const read = holdFirst((url) => url.pathname === "/profile-data");
      const form = page.form;
      let cancelling: Promise<void> | null = null;
      if (refreshing) {
        page.gate.hold = read.gate;
        cancelling = page.click("data-proof-cancel", second.json.proof.id);
        await settle();
        assert.ok(read.taken && page.form === form, `${label}: the refresh has begun and nothing is redrawn`);
      }
      answer.release();
      await clicked;
      assert.equal(page.downloads.length, refreshing ? 0 : 1, `${label}: files saved`);
      read.release();
      await cancelling;
    }
  }
}

// A ready revision's history controls and the signed-letter upload.
async function ready(c: Case) {
  const w = await makeWorld();
  w.run("DELETE FROM legacy_declaration_holds");
  const first = await toCertificateLease(w, c.first);
  const cert = await certificateResult(w, first.lease);
  assert.equal((await w.worker(cert.body)).status, 200);
  const page = await openProfile(w, c.owner, c.search);
  if (c.purpose === "badge") await page.pick("kopi-sintetis");
  assert.ok(page.history().includes(`data-proof-download="${first.proofId}"`), `${c.purpose}: ready`);
  return { w, page, proofId: first.proofId };
}
const stateOfFirst = (w: World, id: string) => w.one("SELECT state FROM brand_proofs WHERE id = ?", id).state;
const chooseLetter = (page: Page) => {
  const letter = page.form.fields.signed_letter_pdf;
  letter.files = [{ name: "letter.pdf", bytes: new TextEncoder().encode("%PDF-1.7 synthetic signed letter") }];
  letter.value = "letter.pdf";
};

// The same page and sign-in, but the listing change redrew the history: the removed control does nothing.
async function removedControl() {
  const c = badgeCase;
  for (const [attribute, point] of [["data-proof-download", "authentication"], ["data-proof-cancel", "authentication"], ["data-proof-download", "answer"]] as const) {
    for (const redraw of [false, true]) {
      const label = `listed: ${attribute} held at ${point}, ${redraw ? "removed" : "kept"}`;
      const w = await makeWorld();
      w.run("DELETE FROM legacy_declaration_holds");
      const first = await toCertificateLease(w, c.first);
      const cert = await certificateResult(w, first.lease);
      assert.equal((await w.worker(cert.body)).status, 200);
      // Only the listing's own lookup supplies the row, so choosing another listing removes it.
      const page = await openProfile(w, c.owner, c.search, (p) => { p.brand_proofs = []; });
      await page.pick("kopi-sintetis");
      let release = () => {};
      if (point === "authentication") release = holdAuth(page);
      else {
        const answer = holdFirst(isLetter);
        page.gate.afterResponse = answer.gate;
        release = answer.release;
      }
      const sent = page.calls.length;
      const clicked = page.click(attribute, first.proofId);
      await settle();
      if (redraw) {
        await page.pick("merek-ditahan");
        assert.ok(!page.history().includes(`${attribute}="${first.proofId}"`), `${label}: the control is gone`);
      }
      release();
      await clicked;
      await settle();
      const acted = page.calls.slice(sent).filter((call) => call === "/trademark-proof" || call.includes("action=letter"));
      if (point === "authentication") assert.equal(acted.length, redraw ? 0 : 1, `${label}: ${JSON.stringify(acted)}`);
      assert.equal(page.downloads.length, attribute === "data-proof-download" && !redraw ? 1 : 0, `${label}: files saved`);
      if (attribute === "data-proof-cancel") assert.equal(stateOfFirst(w, first.proofId), redraw ? "awaiting_signature" : "cancelled", label);
    }
  }
  // Round 12 design-12 acceptance: rejected download after switching listings writes no error to the new status and saves zero files;
  // without switching, it reports the error.
  for (const switched of [true, false]) {
    const label = `F11 R12 download error, ${switched ? "switched" : "unchanged"}`;
    const w = await makeWorld();
    w.run("DELETE FROM legacy_declaration_holds");
    const first = await toCertificateLease(w, c.first);
    const cert = await certificateResult(w, first.lease);
    assert.equal((await w.worker(cert.body)).status, 200);
    const page = await openProfile(w, c.owner, c.search, (p) => { p.brand_proofs = []; });
    await page.pick("kopi-sintetis");
    let rejectDownload!: (err: Error) => void;
    const held = new Promise<void>((_, reject) => { rejectDownload = reject; });
    page.gate.afterResponse = (url) => (isLetter(url) ? held : null);
    const clicked = page.click("data-proof-download", first.proofId);
    await settle();
    if (switched) {
      await page.pick("merek-ditahan");
      assert.ok(!page.history().includes(`data-proof-download="${first.proofId}"`), `${label}: old button removed`);
      assert.equal(page.form.fields.status.textContent, "", `${label}: clean new status`);
    }
    rejectDownload(new Error("synthetic download failure"));
    await clicked;
    await settle();
    assert.equal(page.downloads.length, 0, `${label}: zero files saved`);
    if (switched) assert.equal(page.form.fields.status.textContent, "", `${label}: new status untouched`);
    else assert.equal(page.form.fields.status.textContent, "synthetic download failure", `${label}: error shown`);
  }
  // Round 12 design-12 acceptance: confirmed cancellation on same profile/render refreshes authoritative history
  // even after picker removed its button, without writing to the new selection's status line.
  {
    const label = "F11 R12 confirmed cancel refreshes after button removed";
    const w = await makeWorld();
    w.run("DELETE FROM legacy_declaration_holds");
    const first = await toCertificateLease(w, c.first);
    const cert = await certificateResult(w, first.lease);
    assert.equal((await w.worker(cert.body)).status, 200);
    const page = await openProfile(w, c.owner, c.search, (p) => { p.brand_proofs = []; });
    await page.pick("kopi-sintetis");
    const cancelAnswer = holdFirst(isStart);
    page.gate.afterResponse = cancelAnswer.gate;
    const profileReadsBefore = page.calls.filter((call) => call === "/profile-data").length;
    const clicked = page.click("data-proof-cancel", first.proofId);
    await settle();
    assert.ok(cancelAnswer.taken, `${label}: cancel answer held after commit`);
    assert.equal(stateOfFirst(w, first.proofId), "cancelled", `${label}: cancel committed`);
    await page.pick("merek-ditahan");
    assert.ok(!page.history().includes(`data-proof-cancel="${first.proofId}"`), `${label}: button removed`);
    cancelAnswer.release();
    await clicked;
    await settle();
    const profileReadsAfter = page.calls.filter((call) => call === "/profile-data").length;
    assert.equal(profileReadsAfter, profileReadsBefore + 1, `${label}: authoritative history refreshed`);
    assert.equal(page.form.fields.status.textContent, "", `${label}: no message written to new selection`);
  }
}

async function staleControls() {
  for (const c of [badgeCase, takedownCase]) {
    const next: SignIn = { session: "s2", user: c.other };
    // Cancel: nothing is sent from a page its sign-in has left, and nothing is read after an answer that came too late.
    for (const point of ["entry", "authentication", "answer"] as const) {
      const label = `F11 ${c.purpose} cancel, sign-in changed at ${point}`;
      const s = await ready(c);
      const before = stateOfFirst(s.w, s.proofId);
      let release = () => {};
      if (point === "entry") s.page.changeSignIn(next, { silent: true });
      if (point !== "answer") release = holdAuth(s.page);
      if (point === "answer") {
        const answer = holdFirst(isStart);
        s.page.gate.afterResponse = answer.gate;
        release = answer.release;
      }
      const clicked = s.page.click("data-proof-cancel", s.proofId);
      await settle();
      if (point === "entry") assertCleared(s.page, [s.proofId], `${label}, before the token arrives`);
      else s.page.changeSignIn(next, { silent: true });
      const sent = s.page.calls.length;
      release();
      await clicked;
      await settle();
      assert.deepEqual(s.page.calls.slice(sent), [], `${label}: requests after the change`);
      assert.equal(stateOfFirst(s.w, s.proofId), point === "answer" ? "cancelled" : before, `${label}: row`);
      assertCleared(s.page, [s.proofId], label);
    }
    // Letter: not requested from a page its sign-in has left, not saved for a newer refresh, errors clear it.
    for (const point of ["entry", "authentication"] as const) {
      const label = `F11 ${c.purpose} letter, sign-in changed at ${point}`;
      const s = await ready(c);
      let release = () => {};
      if (point === "entry") s.page.changeSignIn(next, { silent: true });
      else release = holdAuth(s.page);
      const sent = s.page.calls.length;
      const clicked = s.page.click("data-proof-download", s.proofId);
      await settle();
      if (point !== "entry") s.page.changeSignIn(next, { silent: true });
      release();
      await clicked;
      assert.deepEqual(s.page.calls.slice(sent), [], `${label}: requested`);
      assert.equal(s.page.downloads.length, 0, label);
      assertCleared(s.page, [s.proofId], label);
    }
    {
      const label = `F11 ${c.purpose} letter, page refreshed while it was in flight`;
      const s = await ready(c);
      const answer = holdFirst(isLetter);
      s.page.gate.afterResponse = answer.gate;
      const clicked = s.page.click("data-proof-download", s.proofId);
      await settle();
      await s.page.refresh();
      const form = s.page.form;
      answer.release();
      await clicked;
      assert.equal(s.page.downloads.length, 0, `${label}: saved`);
      assert.ok(s.page.form === form && s.page.form.fields.status.textContent === "", `${label}: newer page touched`);
    }
    {
      const label = `F11 ${c.purpose} letter refused after a silent change`;
      const s = await ready(c);
      // Cancelled elsewhere before the letter request is handled: the route refuses it.
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      s.page.gate.hold = (url) => (isLetter(url) ? held : null);
      const clicked = s.page.click("data-proof-download", s.proofId);
      await settle();
      assert.equal((await s.w.applicant(c.owner, { action: "cancel", proof_id: s.proofId })).status, 200);
      s.page.changeSignIn(null, { silent: true });
      release();
      await clicked;
      await settle();
      assert.equal(s.page.downloads.length, 0, label);
      assertCleared(s.page, [s.proofId], label);
    }
    // Signed letter: the control completes; a changed sign-in sends nothing, or nothing further.
    for (const point of ["unchanged", "authentication", "answer"] as const) {
      const label = `F11 ${c.purpose} signed letter, ${point}`;
      const s = await ready(c);
      chooseLetter(s.page);
      let release = () => {};
      if (point === "authentication") release = holdAuth(s.page);
      if (point === "answer") {
        const answer = holdFirst(isLetterUpload);
        s.page.gate.afterResponse = answer.gate;
        release = answer.release;
      }
      const submitted = s.page.submit();
      await settle();
      if (point !== "unchanged") s.page.changeSignIn(next, { silent: true });
      const sent = s.page.calls.length;
      release();
      await submitted;
      await settle();
      const uploaded = s.page.calls.filter((call) => call.includes("upload_signed_letter")).length;
      assert.equal(uploaded, point === "authentication" ? 0 : 1, `${label}: uploads`);
      if (point !== "unchanged") {
        assert.deepEqual(s.page.calls.slice(sent), [], `${label}: requests after the change`);
        assertCleared(s.page, [s.proofId], label);
      }
    }
  }
  // Resuming a started revision: the replacement certificate is not sent for another sign-in, and no profile is read
  // after an answer that came too late.
  for (const point of ["authentication", "upload answer"] as const) {
    const label = `F11 resume, sign-in changed at ${point}`;
    const s = await filled(takedownCase);
    const started = await startProof(s.w, takedownCase.first);
    assert.equal(started.status, 201);
    await s.page.refresh();
    const f = s.page.form.fields;
    assert.equal(s.page.form.getAttribute("data-resume-proof-id"), started.json.proof.id, `${label}: bound`);
    f.certificate_pdf.files = [{ name: "cert.pdf", bytes: budiCert() }];
    f.certificate_pdf.value = "cert.pdf";
    let release: () => void;
    if (point === "authentication") release = holdAuth(s.page);
    else {
      const answer = holdFirst(isUpload);
      s.page.gate.afterResponse = answer.gate;
      release = answer.release;
    }
    const submitted = s.page.submit();
    await settle();
    // Another account, so that a profile read after the change would return something.
    s.page.setUser(takedownCase.other);
    s.page.changeSignIn({ session: "s2", user: takedownCase.other }, { silent: true });
    const sent = s.page.calls.length;
    release();
    await submitted;
    await settle();
    assert.equal(writes(s.page.calls).length, point === "authentication" ? 0 : 1, `${label}: ${JSON.stringify(writes(s.page.calls))}`);
    assert.deepEqual(s.page.calls.slice(sent), [], `${label}: requests after the change`);
    assertCleared(s.page, [], label);
  }
}

// A retried first load watches the sign-in once, not once per attempt.
async function retryListeners() {
  const w = await makeWorld();
  let failures = 3;
  const page = await openProfile(w, "user_owner", "?listing=merek-ditahan", (payload) => {
    if (failures-- > 0) Object.assign(payload, { success: false, message: "synthetic read failure" });
  }, { withoutForm: true });
  await page.retry();
  await page.retry();
  await page.retry();
  assert.ok(page.form, "F11 listener: the third retry loads the page");
  // One registration by the navbar, one by the page.
  assert.equal(page.listenerCount, 2, "listed: the page registered its sign-in listener again on retry");
}

const CASES = { staleSubmit, newerPage, interruptedStart, staleErrors, removedControl, refreshUnderWay, staleControls, retryListeners };

export async function runRound10(only: string[] = []) {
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
  if (failed.length) throw new Error(`Round 10 cases failing: ${failed.join(", ")}`);
  console.log("PASS: Part 2b round 10 reproductions");
}

if (require.main === module) {
  runRound10(process.argv.slice(2)).catch((err) => {
    console.error(err.message);
    process.exit(1);
  });
}
