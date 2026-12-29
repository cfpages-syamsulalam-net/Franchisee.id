// Round 8, R7-01: opening one record's detail replaces that row only. The real dashboard scripts run in a VM over a
// small stand-in page; detail replies are released by hand, and time limits fire when the test says so.
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { counter } from "./_review-fixture";

const t = counter();

class El {
  attrs: Record<string, string> = {};
  children: Array<El | string> = [];
  parent: El | null = null;
  listeners: Record<string, Array<(event: any) => unknown>> = {};
  value = "";
  checked = false;
  disabled = false;
  hidden = false;
  writes = 0;
  classList = { add() {}, remove() {}, toggle() {}, contains: () => false };
  constructor(public tagName: string) {}
  get isConnected(): boolean {
    return this.tagName === "BODY" || Boolean(this.parent?.isConnected);
  }
  setAttribute(name: string, value: string) {
    this.attrs[name] = String(value);
    if (name === "value") this.value = String(value);
    if (name === "checked") this.checked = true;
    if (name === "disabled") this.disabled = true;
  }
  getAttribute(name: string) {
    return name in this.attrs ? this.attrs[name] : null;
  }
  hasAttribute(name: string) {
    return name in this.attrs;
  }
  removeAttribute(name: string) {
    delete this.attrs[name];
  }
  addEventListener(type: string, listener: (event: any) => unknown) {
    (this.listeners[type] ||= []).push(listener);
  }
  click() {
    if (!this.disabled) for (const listener of this.listeners.click || []) listener({ preventDefault() {} });
  }
  append(child: El | string) {
    if (child instanceof El) child.parent = this;
    this.children.push(child);
  }
  appendChild(child: El) {
    this.append(child);
    return child;
  }
  get elements(): El[] {
    return this.children.filter((child): child is El => child instanceof El);
  }
  get firstElementChild() {
    return this.elements[0] || null;
  }
  replaceWith(next: El) {
    const parent = this.parent!;
    parent.writes += 1;
    next.parent = parent;
    parent.children[parent.children.indexOf(this)] = next;
    this.parent = null;
  }
  remove() {
    if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = null;
  }
  set innerHTML(html: string) {
    this.writes += 1;
    this.value = "";
    for (const child of this.elements) child.parent = null;
    this.children = [];
    const stack: El[] = [this];
    for (const m of String(html).matchAll(/<(\/?)([a-zA-Z0-9]+)((?:\s+[^\s=/>]+(?:="[^"]*")?)*)\s*\/?>|([^<]+)/g)) {
      if (m[4] !== undefined) stack[stack.length - 1].append(m[4]);
      else if (m[1]) stack.pop();
      else {
        const element = new El(m[2].toUpperCase());
        for (const a of m[3].matchAll(/([^\s=]+)(?:="([^"]*)")?/g)) element.setAttribute(a[1], a[2] ?? "");
        stack[stack.length - 1].append(element);
        if (!/^(input|br|img|hr)$/i.test(m[2])) stack.push(element);
      }
    }
  }
  get innerHTML(): string {
    return this.children
      .map((c) => (c instanceof El ? `<${c.tagName.toLowerCase()}${Object.entries(c.attrs).map(([k, v]) => ` ${k}="${v}"`).join("")}>${c.innerHTML}</${c.tagName.toLowerCase()}>` : c))
      .join("");
  }
  set textContent(text: string) {
    this.children = [String(text)];
  }
  get textContent(): string {
    return this.children.map((c) => (c instanceof El ? c.textContent : c)).join("");
  }
  matches(selector: string) {
    const attr = /^\[([a-z0-9-]+)(?:="([^"]*)")?\]$/i.exec(selector);
    if (attr) return attr[1] in this.attrs && (attr[2] === undefined || this.attrs[attr[1]] === attr[2]);
    if (selector.startsWith(".")) return (this.attrs.class || "").split(" ").includes(selector.slice(1));
    return false;
  }
  querySelectorAll(selector: string): El[] {
    return this.elements.flatMap((c) => [...(c.matches(selector) ? [c] : []), ...c.querySelectorAll(selector)]);
  }
  querySelector(selector: string) {
    return this.querySelectorAll(selector)[0] || null;
  }
  closest(selector: string): El | null {
    return this.matches(selector) ? this : this.parent?.closest(selector) || null;
  }
}

const PROOF = (name: string, state = "granted") => ({
  id: `bp_${name}`, version: `v_${name}`, cert_brand_name: name, target_slug: "dummy", registration_number: "IDM0000000",
  state, decision_at: "2026-01-01 00:00:00", updated_at: "2026-01-01 00:00:00",
});
const PROOF_PAGE = () => ({ items: [PROOF("default-proof")], total: 45, limit: 20, offset: 0 });

const DATA = (version: string) => ({
  success: true,
  user: { roles: ["admin"], name: "Admin" },
  brand_proofs: PROOF_PAGE() as any,
  overview: {},
  publish_state: {},
  data_quality: [],
  editable_listings: [{ id: "a", brand_name: "Alpha", structured_locations: [] }],
  pending_claims: { summary: { pending_count: 2 }, pending: [{ id: "c1", version: "1", brand_name: "Alpha" }, { id: "c2", version: "1", brand_name: "Beta" }], history: [], next_cursor: "more" },
  pending_premium_payments: [{ id: "p1", version: "1", brand_name: "Alpha" }],
  premium_operations: { email_queue_rows: [{ id: "m1", version: "1", status: "failed", category: "annual" }] },
  edit_suggestions: { summary: { pending: 1 }, pending: [{ id: "e1", version, brand_name: "Alpha" }] },
});
const DETAIL: Record<string, (version: string) => any> = {
  claim: () => ({ id: "c1", version: "1", row_version: "1", brand_name: "Alpha", company_name: "private-claim-marker", status: "pending" }),
  edit: (version) => ({
    id: "e1", version, row_version: version, brand_name: "Alpha", field_name: "json_diff",
    old_value: { phone: "1", short_desc: "old" }, suggested_value: { phone: "2", short_desc: "private-edit-marker" },
  }),
};

async function settle() {
  for (let i = 0; i < 20; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** `panels` also runs the real payment and email modules. */
async function dashboard({ panels = false, noAbort = false } = {}) {
  const body = new El("BODY");
  const nodes: Record<string, El> = {};
  const node = (selector: string) => {
    if (!nodes[selector]) {
      nodes[selector] = new El("DIV");
      nodes[selector].setAttribute(selector.slice(1, -1), "");
      body.appendChild(nodes[selector]);
    }
    return nodes[selector];
  };
  const pending: Array<{ url: string; reply: (status: number, data: any) => void }> = [];
  const timers = new Map<number, () => void>();
  const posts: any[] = [];
  const searches: Array<{ body: any; signal?: AbortSignal; reply: (status: number, data: any) => void }> = [];
  let timerId = 0;
  const served = {
    version: "1", lists: 0, roles: ["admin"], proofs: PROOF_PAGE() as any, reloads: 0,
    // A withdrawal answered with this refusal, or held until the test releases it.
    refusal: null as null | { status: number; error: string }, holdWithdrawal: false,
    // The next full reads fail, or wait until the test releases them.
    failReads: false, holdReads: false, holdHeaders: false,
    // How often the body of a proof list answer was asked for.
    listReads: 0,
  };
  const headers: Array<() => void> = [];
  const reads: Array<{ reply: (status: number, data: any) => void }> = [];
  const held: Array<{ reply: (status: number, data: any) => void }> = [];
  const reply = (status: number, data: any) => ({ status, ok: status < 300, json: async () => data, text: async () => JSON.stringify(await data) });
  const counted = (status: number, data: any) => {
    const answer = reply(status, data);
    return {
      ...answer,
      json: () => (served.listReads += 1, answer.json()),
      text: () => (served.listReads += 1, answer.text()),
    };
  };
  const session = { user: "admin-1" };
  const noop = () => ({ render() {}, bind() {}, renderPayments() {} });
  const win: Record<string, any> = {
    confirm: () => true,
    prompt: () => "checked against an independent source",
    addEventListener() {},
    location: { hash: "", pathname: "/dashboard/", search: "", reload: () => void (served.reloads += 1) },
    sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    fetch: (url: string, init: any) => {
      if (init?.method === "POST") {
        const body = JSON.parse(init.body);
        if (body.action === "list_brand_proofs") {
          return new Promise((resolve) => searches.push({ body, signal: init.signal, reply: (status, data) => resolve(data instanceof Response ? data : counted(status, data)) }));
        }
        posts.push(body);
        if (body.action === "withdraw_brand_proof" && served.holdWithdrawal) {
          return new Promise((resolve) => held.push({ reply: (status, data) => resolve(reply(status, data)) }));
        }
        if (body.action === "withdraw_brand_proof" && served.refusal) {
          return Promise.resolve(reply(served.refusal.status, { success: false, error: served.refusal.error }));
        }
        return Promise.resolve(reply(200, { success: true, result: {} }));
      }
      if (!url.includes("detail_kind")) {
        served.lists += 1;
        if (served.failReads) return Promise.resolve(reply(500, { success: false }));
        if (served.holdReads) {
          return new Promise((resolve) => reads.push({ reply: (status, data) => resolve(reply(status, data)) }));
        }
        const admin = served.roles.includes("admin");
        return Promise.resolve(reply(200, { ...DATA(served.version), user: { roles: served.roles, name: "Admin" }, brand_proofs: admin ? served.proofs : null }));
      }
      return new Promise((resolve) => pending.push({ url, reply: (status, data) => resolve(reply(status, data)) }));
    },
    document: {
      querySelector: node,
      querySelectorAll: (selector: string) => (selector === "[data-dashboard-panel]" ? [node("[data-claim-rows]"), node("[data-edit-rows]")] : []),
      getElementById: () => null,
      addEventListener() {},
      createElement: (tag: string) => new El(tag.toUpperCase()),
      body,
    },
    FranchiseFetch: { readJson: async (res: any) => res.json() },
    FranchiseAuth: {
      get clerk() {
        return { session: { id: `session-${session.user}`, status: "active" }, user: { id: session.user } };
      },
      init: async () => {},
      getAuthHeaders: async () => {
        if (served.holdHeaders) await new Promise<void>((resolve) => headers.push(resolve));
        return { Authorization: "Bearer dummy-token" };
      },
      mountAuthPage() {},
    },
    FranchiseDashboardAccount: { setSession() {}, configure() {} },
    FranchiseDashboardOperations: { createOperations: noop },
    FranchiseDashboardPremium: { createOperations: noop },
    FranchiseDashboardOcr: { createOperations: noop },
    FranchiseDashboardOutreach: { createOutreach: () => ({ render() {}, bind() {} }) },
    setTimeout: (fn: () => void) => (timers.set(++timerId, fn), timerId),
    clearTimeout: (id: number) => void timers.delete(id),
    AbortController,
    URLSearchParams,
    console: { log() {}, warn() {}, error() {} },
  };
  if (noAbort) delete win.AbortController;
  win.window = win;
  const files = ["js/fetch-json.js", "js/dashboard-utils.js", "js/dashboard-review.js"];
  if (panels) {
    delete win.FranchiseDashboardOperations;
    delete win.FranchiseDashboardPremium;
    files.push("js/dashboard-operations.js", "js/dashboard-premium-operations.js");
  }
  for (const file of [...files, "js/dashboard-admin.js"]) runInNewContext(readFileSync(file, "utf8"), win);
  await settle();
  // Deferred work from the first render is not a time limit under test.
  timers.clear();

  const claims = node("[data-claim-rows]");
  const edits = node("[data-edit-rows]");
  const open = async (kind: "claim" | "edit") => {
    (kind === "claim" ? claims : edits).querySelector(`[data-detail-kind="${kind}"]`)!.click();
    await settle();
    return pending.shift()!;
  };
  const answer = async (request: { reply: (s: number, d: any) => void }, kind: "claim" | "edit", status = 200) => {
    request.reply(status, status === 200 ? { success: true, detail: DETAIL[kind](served.version) } : { success: false, error: "ROLE_FORBIDDEN" });
    await settle();
  };
  const box = (field: string) => edits.querySelector(`[value="${field}"]`)!;
  return { body, node, claims, edits, open, answer, box, pending, timers, posts, searches, held, reads, headers, served, session, status: node("[data-dashboard-status]") };
}

// Brand-proof panel: admin only, the latest search wins, and a redraw keeps what was accepted (part 4, P1-04).
async function proofPanel() {
  const d = await dashboard();
  const section = d.node("#dash-brand-proofs");
  const rows = d.node("[data-brand-proof-rows]");
  const query = d.node("[data-bp-search]");
  const filter = d.node("[data-bp-state-filter]");
  const info = d.node("[data-bp-page-info]");
  const press = async (target: El) => {
    for (const listener of rows.listeners.click || []) listener({ target, preventDefault() {} });
    await settle();
  };
  const search = async (text: string, state = "") => {
    query.value = text;
    filter.value = state;
    d.node("[data-bp-search-btn]").click();
    await settle();
    return d.searches.shift()!;
  };
  const ok = async (request: { reply: (s: number, data: any) => void }, items: any[], total = items.length) => {
    request.reply(200, { success: true, items, total });
    await settle();
  };
  const markup = new El("DIV");
  markup.innerHTML = readFileSync("src/components/dashboard/DashboardReviewPanel.astro", "utf8");
  t.check("the page starts with the proof section hidden", markup.querySelector('[id="dash-brand-proofs"]')?.hasAttribute("hidden") === true);
  t.check("an admin sees the section and rows", section.hidden === false && rows.textContent.includes("default-proof") && info.textContent === "1-1 / 45", info.textContent);

  await ok(await search("kedaluwarsa", "expired"), []);
  t.check("an empty search result is shown", rows.textContent.includes("Tidak ada bukti merek"), rows.textContent);
  d.claims.querySelector("[data-claim-next]")!.click();
  await settle();
  t.check("another review update keeps the accepted page and filters",
    !rows.textContent.includes("default-proof") && query.value === "kedaluwarsa" && filter.value === "expired", rows.textContent);

  const slow = await search("lama");
  const fast = await search("baru");
  await ok(fast, [PROOF("newer")]);
  await ok(slow, [PROOF("older")]);
  t.check("a late earlier search is discarded", rows.textContent.includes("newer") && !rows.textContent.includes("older"), rows.textContent);
  const lost = await search("gagal-lama");
  const won = await search("baru");
  await ok(won, [PROOF("newer")]);
  lost.reply(500, { success: false, message: "late failure" });
  await settle();
  t.check("a late failure is discarded", rows.textContent.includes("newer") && !d.status.textContent.includes("late failure"), d.status.textContent);

  await ok(await search("halaman"), [PROOF("first")], 45);
  query.value = "typed but not searched";
  d.node("[data-bp-next]").click();
  await settle();
  const next = d.searches.shift()!;
  t.check("paging uses the searched filters", next.body.query === "halaman" && next.body.offset === 20, JSON.stringify(next.body));
  await ok(next, [PROOF("second-page")], 45);
  t.check("the next page is numbered from its offset", info.textContent === "21-21 / 45", info.textContent);

  const broken = await search("rusak", "granted");
  broken.reply(500, { success: false, message: "read failed" });
  await settle();
  const retry = rows.querySelector("[data-bp-retry]");
  t.check("a failed read is not shown as an empty list", Boolean(retry) && !rows.textContent.includes("Tidak ada"), rows.textContent);
  await press(retry!);
  const retried = d.searches.shift()!;
  t.check("retry repeats the same search", retried?.body.query === "rusak" && retried?.body.state === "granted", JSON.stringify(retried?.body));
  await ok(retried, [PROOF("<img src=x>")]);
  t.check("proof text is escaped", rows.querySelectorAll("[data-bp-withdraw]").length === 1 && !rows.innerHTML.includes("<img"), rows.innerHTML);

  d.node("[data-bp-reason-select]").value = "admin_error";
  await press(rows.querySelector("[data-bp-withdraw]")!);
  t.check("withdrawal sends the listed version", // The stand-in page keeps entities in attributes; a browser decodes them.
    d.posts.some((post) => post.action === "withdraw_brand_proof" && post.proof_id === "bp_&lt;img src=x&gt;" && post.expected_version === "v_&lt;img src=x&gt;"), JSON.stringify(d.posts));
  t.check("a full reload clears the filters its default page replaces", query.value === "" && filter.value === "" && rows.textContent.includes("default-proof"), `${query.value}|${filter.value}`);

  // The role is lost while a search is under way.
  const outstanding = await search("tertunda", "granted");
  d.served.roles = ["staff"];
  await press(rows.querySelector("[data-bp-withdraw]")!);
  t.check("a staff reload hides and empties the section", section.hidden === true && rows.textContent === "", rows.textContent);
  t.check("the search controls are cleared", query.value === "" && filter.value === "" && info.textContent === "-", `${query.value}|${filter.value}|${info.textContent}`);
  await ok(outstanding, [PROOF("after-switch")]);
  t.check("the reply to the admin's search writes nothing", rows.textContent === "" && section.hidden === true, rows.textContent);
  d.claims.querySelector("[data-claim-next]")?.click();
  await settle();
  t.check("no proof data returns on a staff redraw", rows.textContent === "" && !d.body.textContent.includes("after-switch"));

  const failedRead = await dashboard();
  failedRead.served.proofs = { unavailable: true };
  const failedRows = failedRead.node("[data-brand-proof-rows]");
  failedRead.node("[data-bp-reason-select]").value = "admin_error";
  for (const listener of failedRows.listeners.click || []) listener({ target: failedRows.querySelector("[data-bp-withdraw]")!, preventDefault() {} });
  await settle();
  t.check("a reload whose proof read failed offers a retry and the other tabs still work",
    Boolean(failedRows.querySelector("[data-bp-retry]")) && failedRead.claims.textContent.includes("Alpha"), failedRows.textContent);
}

async function reverseOrder() {
  const d = await dashboard();
  const area = d.node("[data-location-text]");
  const location = d.node("[data-location-listing-select]");
  const listing = d.node("[data-listing-select]");
  location.value = "a";
  listing.value = "a";
  area.value = "Bandung | area";
  const claim = await d.open("claim");
  const edit = await d.open("edit");
  await d.answer(edit, "edit");
  t.check("the second detail is shown first", d.edits.textContent.includes("private-edit-marker"));
  d.box("short_desc").checked = false;
  const editRow = d.edits.firstElementChild;
  const claimSummary = d.claims.querySelector("[data-detail-row]");
  await d.answer(claim, "claim");
  t.check("the first detail replaces its own row", d.claims.textContent.includes("private-claim-marker") && claimSummary?.isConnected === false);
  t.check("the typed area survives", area.value === "Bandung | area", area.value);
  t.check("both listing selections survive", location.value === "a" && listing.value === "a");
  t.check("the other row is not redrawn", d.edits.firstElementChild === editRow);
  t.check("the removed tick stays removed", d.box("short_desc").checked === false && d.box("phone").checked === true);
  t.check("only the replaced row got new controls", d.claims.querySelectorAll("[data-review-claim]").every((b) => b.listeners.click?.length === 1));

  // A deliberate full render of the same versions keeps the choice.
  d.claims.querySelector("[data-claim-next]")!.click();
  await settle();
  t.check("a same-version redraw keeps the choice", d.box("short_desc")?.checked === false && d.box("phone")?.checked === true);
  d.edits.querySelector('[data-decision="approve"]')!.click();
  await settle();
  t.check("approval sends only the chosen fields", JSON.stringify(d.posts[0]?.approved_fields) === '["phone"]', JSON.stringify(d.posts[0]));
}

async function changedVersion() {
  const d = await dashboard();
  await d.answer(await d.open("edit"), "edit");
  d.box("short_desc").checked = false;
  d.served.version = "2";
  d.edits.querySelector('[data-decision="approve"]')!.click();
  await settle();
  await d.answer(await d.open("edit"), "edit");
  t.check("a new version starts with its own choices", d.box("short_desc").checked === true && d.box("short_desc").getAttribute("data-choice-version") === "2");
}

async function failures() {
  {
    const d = await dashboard();
    const button = d.claims.querySelector('[data-detail-kind="claim"]')!;
    const late = await d.open("claim");
    t.check("the button waits while the read runs", button.disabled === true);
    const before = d.claims.writes;
    for (const fire of [...d.timers.values()]) fire();
    await settle();
    t.check("a read that runs out of time says so and frees the button", button.disabled === false && d.status.textContent.includes("tidak merespons"), d.status.textContent);
    await d.answer(late, "claim");
    t.check("its late reply writes nothing", d.claims.writes === before && !d.claims.textContent.includes("private-claim-marker"));
    await d.answer(await d.open("claim"), "claim");
    t.check("pressing again shows the detail", d.claims.textContent.includes("private-claim-marker"));
  }
  {
    const d = await dashboard();
    const first = await d.open("claim");
    const second = await d.open("edit");
    await d.answer(first, "claim", 403);
    await d.answer(second, "edit");
    t.check("403 ends the session and a later reply writes nothing", d.claims.textContent === "" && d.edits.textContent === "");
  }
  {
    const d = await dashboard();
    const request = await d.open("claim");
    d.session.user = "someone-else";
    await d.answer(request, "claim");
    t.check("another account signed in: no detail is written", !d.body.textContent.includes("private-claim-marker") && d.claims.textContent === "");
  }
}

const failed = async (request: { reply: (s: number, d: any) => void }, status: number) => {
  request.reply(status, { success: false, message: "<b>pesan</b> " + status, error: status === 404 ? "DETAIL_UNAVAILABLE" : "DETAIL_CHANGED" });
  await settle();
};

// A record that is gone or changed marks its own row only; nothing else is redrawn or reloaded.
async function staleRows() {
  for (const status of [404, 409]) {
    const d = await dashboard();
    const area = d.node("[data-location-text]");
    const location = d.node("[data-location-listing-select]");
    location.value = "a";
    area.value = "Bandung | area";
    await d.answer(await d.open("edit"), "edit");
    d.box("short_desc").checked = false;
    const editRow = d.edits.firstElementChild;
    const row = (id: string) => d.claims.querySelector(`[data-detail-row="claim:${id}"]`)!;
    const open = async (id: string) => {
      row(id).querySelector("[data-detail-kind]")!.click();
      await settle();
      return d.pending.shift()!;
    };
    const first = await open("c1");
    const other = await open("c2");
    const otherRow = row("c2");
    const lists = d.served.lists;
    await failed(first, status);
    t.check(`${status}: no automatic reload`, d.served.lists === lists, String(d.served.lists - lists));
    t.check(`${status}: the draft, the selection and the removed tick survive`,
      area.value === "Bandung | area" && location.value === "a" && d.box("short_desc").checked === false);
    t.check(`${status}: other rows are untouched`, d.edits.firstElementChild === editRow && row("c2") === otherRow);
    const stale = row("c1");
    t.check(`${status}: the row offers no decision and no detail`,
      !stale.querySelector("[data-detail-kind]") && !stale.querySelector("[data-review-claim]") && Boolean(stale.querySelector("[data-refresh-dashboard]")),
      stale.textContent);
    t.check(`${status}: the status is plain text`, d.status.textContent.includes("pesan") && d.status.elements.length === 0, d.status.textContent);
    other.reply(200, { success: true, detail: { id: "c2", version: "1", row_version: "1", brand_name: "Beta", company_name: "second-marker", status: "pending" } });
    await settle();
    t.check(`${status}: the other detail in flight still arrives`, row("c2").textContent.includes("second-marker"));
    d.claims.querySelector("[data-claim-next]")!.click();
    await settle();
    t.check(`${status}: a full redraw keeps the mark`, !row("c1").querySelector("[data-detail-kind]"));
    const before = d.served.lists;
    row("c1").querySelector("[data-refresh-dashboard]")?.click();
    await settle();
    t.check(`${status}: the explicit refresh reloads and clears the mark`, d.served.lists === before + 1 && Boolean(row("c1").querySelector("[data-detail-kind]")));
  }
  for (const [kind, rows] of [["payment", "[data-premium-payment-rows]"], ["email", "[data-premium-email-queue]"]] as const) {
    for (const status of [404, 409, 500]) {
      const d = await dashboard({ panels: true });
      const list = d.node(rows);
      const press = async () => {
        list.querySelector("[data-detail-id]")!.click();
        await settle();
        return d.pending.shift()!;
      };
      const request = await press();
      const lists = d.served.lists;
      await failed(request, status);
      t.check(`${kind} ${status}: no automatic reload`, d.served.lists === lists);
      if (status === 500) {
        t.check(`${kind} 500: the button works again`, list.querySelector("[data-detail-id]")?.disabled === false);
      } else {
        t.check(`${kind} ${status}: no decision is offered on the stale row`,
          !list.querySelector("[data-detail-id]") && !list.querySelector("[data-email-action]") && !list.querySelector("[data-review-premium]")
          && Boolean(list.querySelector("[data-refresh-dashboard]")), list.textContent);
      }
    }
  }
}

// The server refuses a proof action because the admin grant is gone: the whole dashboard closes, once.
async function lostAdmin() {
  const open = async (options: { noAbort?: boolean } = {}) => {
    const d = await dashboard(options);
    const section = d.node("#dash-brand-proofs");
    const rows = d.node("[data-brand-proof-rows]");
    const query = d.node("[data-bp-search]");
    const press = async (button: El) => {
      for (const listener of rows.listeners.click || []) listener({ target: button, preventDefault() {} });
      await settle();
    };
    const search = async (text: string) => {
      query.value = text;
      d.node("[data-bp-search-btn]").click();
      await settle();
      return d.searches.shift()!;
    };
    d.node("[data-bp-reason-select]").value = "admin_error";
    const button = () => rows.querySelector("[data-bp-withdraw]")!;
    return { d, section, rows, query, press, search, button };
  };
  const denial = { success: false, error: "ADMIN_REQUIRED" };
  const late = { success: true, total: 1, items: [PROOF("late-admin-proof")] };
  const closed = (label: string, w: Awaited<ReturnType<typeof open>>) => {
    const filter = w.d.node("[data-bp-state-filter]");
    const info = w.d.node("[data-bp-page-info]");
    t.check(`${label}: the section is hidden and empty`, w.section.hidden === true && w.rows.textContent === "" && !w.rows.querySelector("[data-bp-retry]"), w.rows.textContent);
    t.check(`${label}: the search controls are empty`, w.query.value === "" && filter.value === "" && info.textContent === "-", `${w.query.value}|${info.textContent}`);
    t.check(`${label}: the page is reloaded once for a fresh sign-in check`, w.d.served.reloads === 1, String(w.d.served.reloads));
    t.check(`${label}: no proof is left anywhere on screen`, !/default-proof|late-admin-proof|delayed-data/.test(w.d.body.textContent));
  };

  // A refusal is decided by its status: a body that is still on its way cannot turn it into a retry.
  for (const status of [401, 403]) {
    const w = await open();
    await w.d.answer(await w.d.open("claim"), "claim");
    const selected = () => w.d.body.textContent.includes("private-claim-marker");
    t.check("claim open before list refusal", selected());
    const request = await w.search("current");
    let release!: (value: unknown) => void;
    const body = new Promise(resolve => { release = resolve; });
    request.reply(status, body);
    await settle();
    const verify = (phase: string) => {
      closed(status + " " + phase, w);
      t.check(phase + " cleared detail and timer", !selected() && w.d.timers.size === 0);
      t.check(phase + " no mutation", w.d.posts.length === 0);
    };
    verify("at status");
    const message = w.d.status.textContent;
    for (const fire of [...w.d.timers.values()]) fire();
    await settle();
    verify("after deadline");
    release({ success: false, error: status === 401 ? "INVALID_SESSION" : "ADMIN_REQUIRED" });
    await settle();
    verify("after body");
    t.check("refusal message survives", !!message && w.d.status.textContent === message);
  }
  await refusalLifetime(open, closed);

  const withdrawn = await open();
  const prior = await withdrawn.search("sebelum");
  const button = withdrawn.button();
  withdrawn.d.served.refusal = { status: 403, error: "ADMIN_REQUIRED" };
  await withdrawn.press(button);
  closed("a refused withdrawal", withdrawn);
  const message = withdrawn.d.status.textContent;
  prior.reply(200, late);
  await settle();
  closed("then an earlier search succeeds", withdrawn);
  withdrawn.d.claims.querySelector("[data-claim-next]")?.click();
  await settle();
  closed("then a redraw is asked for", withdrawn);
  t.check("the refusal message stays", withdrawn.d.status.textContent === message && message !== "", withdrawn.d.status.textContent);
  const posts = withdrawn.d.posts.length;
  await withdrawn.press(button);
  t.check("no second action is sent", withdrawn.d.posts.length === posts && posts === 1, String(withdrawn.d.posts.length));

  const failing = await open();
  const stale = await failing.search("sebelum");
  failing.d.served.refusal = { status: 403, error: "ADMIN_REQUIRED" };
  await failing.press(failing.button());
  const shown = failing.d.status.textContent;
  stale.reply(500, { success: false, message: "late failure" });
  await settle();
  closed("then an earlier search fails", failing);
  t.check("a late failure says nothing", failing.d.status.textContent === shown, failing.d.status.textContent);

  const listed = await open();
  const current = await listed.search("sekarang");
  current.reply(403, denial);
  await settle();
  closed("a refused search", listed);

  // The refusal of an overtaken search still counts, and two refusals close the dashboard only once.
  const overtaken = await open();
  const first = await overtaken.search("lama");
  const second = await overtaken.search("baru");
  first.reply(403, denial);
  await settle();
  closed("a refused search that was overtaken", overtaken);
  second.reply(403, denial);
  await settle();
  closed("a second refusal", overtaken);

  // An answer meant for a dashboard that has since been replaced changes nothing.
  const replaced = await open();
  const old = await replaced.search("lama");
  await replaced.press(replaced.button());
  old.reply(403, denial);
  await settle();
  t.check("a refusal for a replaced dashboard is ignored",
    replaced.section.hidden === false && replaced.d.served.reloads === 0 && replaced.rows.textContent.includes("default-proof"), replaced.rows.textContent);

  // A reload under way has replaced nothing yet: a refusal that arrives meanwhile still closes the dashboard.
  const delayed = () => ({ ...DATA("1"), brand_proofs: { items: [PROOF("delayed-data")], total: 1, limit: 20, offset: 0 } });
  const redraw = async (w: Awaited<ReturnType<typeof open>>) => {
    w.d.claims.querySelector("[data-claim-next]")?.click();
    await settle();
  };

  const unrefreshed = await open();
  const during = await unrefreshed.search("sebelum");
  unrefreshed.d.served.failReads = true;
  await unrefreshed.press(unrefreshed.button());
  during.reply(403, denial);
  await settle();
  closed("a refusal after a failed reload", unrefreshed);
  unrefreshed.d.served.failReads = false;
  await redraw(unrefreshed);
  closed("a redraw after a failed reload and a refusal", unrefreshed);
  t.check("only the one withdrawal was sent", unrefreshed.d.posts.length === 1, String(unrefreshed.d.posts.length));

  const loading = await open();
  const meanwhile = await loading.search("sebelum");
  loading.d.served.holdReads = true;
  const oldButton = loading.button();
  await loading.press(oldButton);
  meanwhile.reply(403, denial);
  await settle();
  closed("a refusal during a reload", loading);
  const denied = loading.d.status.textContent;
  loading.d.reads.shift()!.reply(200, delayed());
  await settle();
  closed("then the earlier admin read arrives", loading);
  loading.d.served.holdReads = false;
  await redraw(loading);
  await loading.press(oldButton);
  closed("then a redraw and a press", loading);
  t.check("the access message stays and no second action is sent",
    loading.d.status.textContent === denied && loading.d.posts.length === 1, `${loading.d.status.textContent} ${loading.d.posts.length}`);

  const lateFailure = await open();
  const pendingSearch = await lateFailure.search("sebelum");
  lateFailure.d.served.holdReads = true;
  await lateFailure.press(lateFailure.button());
  pendingSearch.reply(403, denial);
  await settle();
  const final = lateFailure.d.status.textContent;
  lateFailure.d.reads.shift()!.reply(500, { success: false });
  await settle();
  closed("then the earlier read fails", lateFailure);
  t.check("a refresh failure after the dashboard closed says nothing", lateFailure.d.status.textContent === final, lateFailure.d.status.textContent);

  // Without a refusal, a failed refresh is reported and only a read is offered again.
  const notice = await open();
  await notice.search("sebelum");
  notice.d.served.failReads = true;
  await notice.press(notice.button());
  t.check("a failed refresh says the withdrawal succeeded and, beside the button, that the list is old",
    notice.d.status.textContent.includes("berhasil dicabut") && !notice.d.status.textContent.includes("belum bisa")
    && notice.rows.textContent.includes("belum bisa dimuat ulang"), `${notice.d.status.textContent} | ${notice.rows.textContent}`);
  const retry = notice.rows.querySelector("[data-bp-retry]");
  t.check("the old rows give way to a fresh read, with nothing left to withdraw",
    notice.section.hidden === false && Boolean(retry) && !notice.rows.querySelector("[data-bp-withdraw]") && notice.d.served.reloads === 0, notice.rows.textContent);
  if (retry) {
    notice.d.searches.length = 0;
    await notice.press(retry);
    const fresh = notice.d.searches.shift();
    fresh?.reply(200, { success: true, total: 1, items: [PROOF("reread", "withdrawn")] });
    await settle();
    t.check("the fresh read shows the list and submits nothing",
      notice.rows.textContent.includes("reread") && notice.d.posts.length === 1, `${notice.rows.textContent} ${notice.d.posts.length}`);
  }

  // A refresh overtaken by a newer one that succeeds says nothing when it fails.
  const twice = await open();
  twice.d.served.holdReads = true;
  await twice.press(twice.button());
  twice.d.served.holdReads = false;
  await twice.press(twice.button());
  const good = { status: twice.d.status.textContent, rows: twice.rows.textContent };
  twice.d.reads.shift()!.reply(500, { success: false });
  await settle();
  t.check("a failure for a replaced dashboard says nothing",
    twice.d.status.textContent === good.status && twice.rows.textContent === good.rows, twice.d.status.textContent);

  await retryAfterWithdrawal(open);
  await recoveryAfterReload(open);
  await retryOwnership(open);

  const self = await open();
  self.d.served.refusal = { status: 403, error: "SELF_WITHDRAWAL_FORBIDDEN" };
  await self.press(self.button());
  t.check("refusing to withdraw one's own proof keeps the admin page",
    self.section.hidden === false && self.d.served.reloads === 0 && self.rows.textContent.includes("default-proof")
    && self.d.status.textContent.includes("SELF_WITHDRAWAL_FORBIDDEN"), self.d.status.textContent);

  for (const [label, status, data] of [["success", 200, { success: true }], ["failure", 500, { success: false, message: "late withdrawal failure" }]] as const) {
    const w = await open();
    const search = await w.search("sebelum");
    w.d.served.holdWithdrawal = true;
    await w.press(w.button());
    search.reply(403, denial);
    await settle();
    const before = { status: w.d.status.textContent, lists: w.d.served.lists };
    w.d.held.shift()!.reply(status, data);
    await settle();
    t.check(`a withdrawal ${label} arriving after the dashboard closed changes nothing`,
      w.d.status.textContent === before.status && w.d.served.lists === before.lists && w.rows.textContent === "", w.d.status.textContent);
  }
}

// After a confirmed withdrawal and a failed reload, the rows, the controls, the retry and the warning describe one read.
type Panel = {
  d: Awaited<ReturnType<typeof dashboard>>; section: El; rows: El; query: El;
  press: (button: El) => Promise<void>; search: (text: string) => Promise<any>; button: () => El;
};
async function retryAfterWithdrawal(open: () => Promise<Panel>) {
  const parts = (w: Panel) => ({
    filter: w.d.node("[data-bp-state-filter]"), info: w.d.node("[data-bp-page-info]"),
    prev: w.d.node("[data-bp-prev]"), next: w.d.node("[data-bp-next]"),
  });
  const press = async (button: El) => { button.click(); await settle(); };
  const answer = async (request: any, items: any[], total = items.length, status = 200) => {
    request.reply(status, status === 200 ? { success: true, total, items } : { success: false, message: "newer read failed" });
    await settle();
  };
  const sent = (request: any) => JSON.stringify([request.body.query, request.body.state, request.body.offset, request.body.limit]);
  const warned = (w: Panel) => w.rows.textContent.includes("belum bisa dimuat ulang") || w.d.status.textContent.includes("Coba lagi");
  const retryView = (label: string, w: Panel, query: string, state: string) => {
    const { filter, info, prev, next } = parts(w);
    t.check(`${label}: the retry view has no row to withdraw and no paging`,
      Boolean(w.rows.querySelector("[data-bp-retry]")) && !w.rows.querySelector("[data-bp-withdraw]") && prev.disabled && next.disabled && info.textContent === "-",
      `${w.rows.textContent} ${info.textContent}`);
    t.check(`${label}: the controls name the read the retry will send`, w.query.value === query && filter.value === state, `${w.query.value}|${filter.value}`);
  };
  const retry = async (w: Panel) => {
    w.d.searches.length = 0;
    const button = w.rows.querySelector("[data-bp-retry]");
    if (button) await w.press(button);
    return w.d.searches.shift();
  };

  // A search still unanswered when the reload starts.
  const u = await open();
  parts(u).filter.value = "expired";
  const first = await u.search("sebelum");
  u.d.served.failReads = true;
  await u.press(u.button());
  await answer(first, [PROOF("default-proof")]);
  retryView("unanswered search", u, "sebelum", "expired");
  const reread = await retry(u);
  t.check("retry request agrees with both visible controls", Boolean(reread) && sent(reread) === '["sebelum","expired",0,20]', reread ? sent(reread) : "none");
  if (reread) await answer(reread, reread.body.state === "expired" ? [] : [PROOF("other-brand")]);
  t.check("successful retry retires its warning and keeps the filter truthful",
    !warned(u) && u.d.posts.length === 1 && u.rows.textContent.includes("Tidak ada bukti merek") && !u.rows.querySelector("[data-bp-withdraw]"),
    `${u.d.status.textContent} | ${u.rows.textContent}`);

  // A newer search answers before the older reload fails.
  const v = await open();
  v.d.served.holdReads = true;
  await v.press(v.button());
  await answer(await v.search("baru"), [PROOF("baru", "withdrawn")]);
  const settled = v.d.status.textContent;
  v.d.reads.shift()!.reply(500, { success: false });
  await settle();
  t.check("older refresh failure cannot contradict a newer successful read",
    v.rows.textContent.includes("baru") && !warned(v) && !v.rows.querySelector("[data-bp-retry]") && v.d.status.textContent === settled && v.d.posts.length === 1,
    `${v.d.status.textContent} | ${v.rows.textContent}`);

  const failedNewer = await open();
  failedNewer.d.served.holdReads = true;
  await failedNewer.press(failedNewer.button());
  await answer(await failedNewer.search("baru"), [], 0, 500);
  failedNewer.d.reads.shift()!.reply(500, { success: false });
  await settle();
  t.check("a newer failed read keeps its own message",
    failedNewer.d.status.textContent === "newer read failed" && !warned(failedNewer) && failedNewer.d.posts.length === 1,
    `${failedNewer.d.status.textContent} | ${failedNewer.rows.textContent}`);

  // The reload fails while a newer search is still out.
  for (const items of [[PROOF("baru", "withdrawn")], []]) {
    const w = await open();
    w.d.served.holdReads = true;
    await w.press(w.button());
    parts(w).filter.value = "withdrawn";
    const newer = await w.search("baru");
    w.d.reads.shift()!.reply(500, { success: false });
    await settle();
    retryView(`pending newer search (${items.length})`, w, "baru", "withdrawn");
    await answer(newer, items);
    t.check(`pending newer search (${items.length}): its answer replaces the view and the warning`,
      w.rows.textContent.includes(items.length ? "baru" : "Tidak ada bukti merek") && !w.rows.querySelector("[data-bp-retry]") && !warned(w)
      && w.query.value === "baru" && parts(w).filter.value === "withdrawn" && w.d.posts.length === 1, `${w.d.status.textContent} | ${w.rows.textContent}`);
  }

  // A search sent while the withdrawal itself was still out is the latest one.
  const during = await open();
  during.d.served.holdWithdrawal = true;
  during.d.served.failReads = true;
  await during.press(during.button());
  parts(during).filter.value = "granted";
  const overtaken = await during.search("saat-kirim");
  during.d.held.shift()!.reply(200, { success: true });
  await settle();
  await answer(overtaken, [PROOF("default-proof")]);
  retryView("search during the withdrawal", during, "saat-kirim", "granted");
  const resent = await retry(during);
  t.check("search during the withdrawal: the retry sends it", Boolean(resent) && sent(resent) === '["saat-kirim","granted",0,20]', resent ? sent(resent) : "none");

  // A filtered second page, with a page size the server chose.
  const paged = await open();
  paged.d.served.proofs = { items: [PROOF("default-proof")], total: 45, limit: 10, offset: 0 };
  await paged.press(paged.button());
  parts(paged).filter.value = "granted";
  await answer(await paged.search("halaman"), [PROOF("first")], 45);
  await press(parts(paged).next);
  await answer(paged.d.searches.shift()!, [PROOF("second-page")], 45);
  paged.query.value = "typed only";
  paged.d.served.failReads = true;
  await paged.press(paged.button());
  retryView("filtered second page", paged, "halaman", "granted");
  paged.d.served.failReads = false;
  await press(paged.d.claims.querySelector("[data-claim-next]")!);
  await paged.d.answer(await paged.d.open("claim"), "claim");
  retryView("filtered second page after a redraw", paged, "halaman", "granted");
  t.check("the warning survives the redraw", paged.rows.textContent.includes("belum bisa dimuat ulang"), paged.rows.textContent);
  const second = await retry(paged);
  t.check("the retry sends the second page's criteria, offset and limit",
    Boolean(second) && sent(second) === '["halaman","granted",10,10]', second ? sent(second) : "none");
  if (second) await answer(second, [PROOF("second-again", "withdrawn")], 11);
  t.check("its answer is numbered from that offset", parts(paged).info.textContent === "11-11 / 11" && !warned(paged), parts(paged).info.textContent);

  // Nothing submitted, and a submitted search that a newer dashboard has replaced: the page on screen decides.
  for (const earlier of [false, true]) {
    const w = await open();
    if (earlier) {
      await answer(await w.search("lama"), [PROOF("lama")]);
      await w.press(w.button());
    }
    w.d.served.failReads = true;
    await w.press(w.button());
    const label = earlier ? "after a newer dashboard" : "with no search";
    retryView(label, w, "", "");
    const again = await retry(w);
    t.check(`${label}: the retry reads the default list`, Boolean(again) && sent(again) === '["","",0,20]', again ? sent(again) : "none");
  }
}

// A retry belongs to the read it was drawn for: a later submitted read takes its place.
async function retryOwnership(open: () => Promise<Panel>) {
  const filterOf = (w: Panel) => w.d.node("[data-bp-state-filter]");
  const retryOf = (w: Panel) => w.rows.querySelector("[data-bp-retry]");
  const choose = async (w: Panel, state: string) => {
    filterOf(w).value = state;
    for (const change of filterOf(w).listeners.change) change({});
    await settle();
    return w.d.searches.shift()!;
  };
  const redraw = async (w: Panel) => {
    w.d.claims.querySelector("[data-claim-next]")!.click();
    await settle();
  };
  const reply = async (request: any, status = 200) => {
    const items = request.body.state === "expired" ? [] : [PROOF("awal-second")];
    request.reply(status, status === 200 ? { success: true, total: items.length, items } : { success: false, message: "newer read failed" });
    await settle();
  };
  const sent = (request: any) => request ? JSON.stringify([request.body.query, request.body.state, request.body.offset, request.body.limit]) : "none";
  // Presses a button, current or not, and returns the list read it caused.
  const pressed = async (w: Panel, button: El | null | undefined) => {
    w.d.searches.length = 0;
    if (button) await w.press(button);
    return w.d.searches.shift();
  };
  const truthful = (w: Panel) => filterOf(w).value === "expired" && w.rows.textContent.includes("Tidak ada bukti merek")
    && !w.rows.querySelector("[data-bp-withdraw]") && w.d.posts.length === 1;
  const waiting = (w: Panel) => !retryOf(w) && !w.rows.querySelector("[data-bp-withdraw]")
    && w.d.node("[data-bp-prev]").disabled && w.d.node("[data-bp-next]").disabled && w.rows.textContent.includes("Memuat");

  // A search is out when the reload fails, then the status changes.
  for (const reverse of [false, true]) {
    const w = await open();
    w.d.served.holdReads = true;
    await w.press(w.button());
    w.d.served.holdReads = false;
    filterOf(w).value = "granted";
    const a = await w.search("awal");
    w.d.reads.shift()!.reply(500, { success: false });
    await settle();
    const held = retryOf(w);
    t.check(`pending read (${reverse}): the warning has a retry that cannot be pressed`,
      Boolean(held?.disabled) && w.rows.textContent.includes("belum bisa dimuat ulang") && !(await pressed(w, held)), w.rows.textContent);
    const b = await choose(w, "expired");
    await redraw(w);
    t.check(`pending read (${reverse}): the newer read shows as loading, also after a redraw`, waiting(w), w.rows.textContent);
    const c = await pressed(w, retryOf(w) || held);
    t.check(`pending read (${reverse}): no retry can send another read`, !c, sent(c));
    const requests = [a, b, ...(c ? [c] : [])];
    if (reverse) requests.reverse();
    for (const request of requests) await reply(request);
    t.check(`pending read (${reverse}): the latest status wins`, truthful(w), `${filterOf(w).value} | ${w.rows.textContent}`);
  }

  // Nothing is out when the reload fails; the old retry button must not undo the next search.
  const idle = await open();
  idle.d.served.failReads = true;
  await idle.press(idle.button());
  idle.d.served.failReads = false;
  const old = retryOf(idle)!;
  const next = await choose(idle, "expired");
  await redraw(idle);
  t.check("new search over a retry view: loading, with no retry", waiting(idle), idle.rows.textContent);
  const stale = await pressed(idle, old);
  t.check("new search over a retry view: the old button sends nothing", !stale, sent(stale));
  await reply(next);
  if (stale) await reply(stale);
  t.check("new search over a retry view: its answer stays", truthful(idle) && !idle.rows.textContent.includes("belum bisa"), idle.rows.textContent);

  // The newer search fails: the retry is its own.
  const failing = await open();
  failing.d.served.failReads = true;
  await failing.press(failing.button());
  const first = retryOf(failing)!;
  failing.query.value = "baru";
  await reply(await choose(failing, "expired"), 500);
  const ignored = await pressed(failing, first);
  t.check("failed newer search: an earlier button sends nothing", !ignored, sent(ignored));
  failing.query.value = "typed only";
  const again = await pressed(failing, retryOf(failing));
  t.check("failed newer search: the retry sends its criteria only", sent(again) === '["baru","expired",0,20]', sent(again));
  if (again) await reply(again);
  t.check("failed newer search: the retry answer replaces the view", truthful(failing), failing.rows.textContent);

  // Another action reloads the dashboard, and fails, while a read is out: the loading view gets its retry back.
  const dropped = await open();
  dropped.d.served.failReads = true;
  await dropped.press(dropped.button());
  dropped.d.served.failReads = false;
  await dropped.d.answer(await dropped.d.open("edit"), "edit");
  const out = await choose(dropped, "expired");
  dropped.d.served.failReads = true;
  dropped.d.edits.querySelector('[data-decision="approve"]')!.click();
  await settle();
  await reply(out);
  const back = await pressed(dropped, retryOf(dropped));
  t.check("dropped read: the panel offers that read again", sent(back) === '["","expired",0,20]', `${sent(back)} ${dropped.rows.textContent}`);

  // A read sent while the withdrawal was out answers during the reload, which then fails.
  const during = await open();
  during.d.served.holdWithdrawal = true;
  during.d.served.holdReads = true;
  await during.press(during.button());
  filterOf(during).value = "granted";
  await reply(await during.search("satu"), 500);
  const two = await choose(during, "expired");
  during.d.held.shift()!.reply(200, { success: true });
  await settle();
  await reply(two);
  during.d.reads.shift()!.reply(500, { success: false });
  await settle();
  t.check("read dropped by the reload: the warning stays with an enabled retry",
    during.rows.textContent.includes("belum bisa dimuat ulang") && retryOf(during)?.disabled === false, during.rows.textContent);
  const resent = await pressed(during, retryOf(during));
  t.check("read dropped by the reload: the retry sends it", sent(resent) === '["satu","expired",0,20]', sent(resent));

  // A closed dashboard leaves no working button behind.
  const closedUp = await open();
  closedUp.d.served.failReads = true;
  await closedUp.press(closedUp.button());
  const leftover = retryOf(closedUp)!;
  (await pressed(closedUp, leftover))!.reply(403, { success: false, error: "ADMIN_REQUIRED" });
  await settle();
  const after = await pressed(closedUp, leftover);
  t.check("lost admin access: the dashboard closes and the button sends nothing",
    closedUp.section.hidden === true && closedUp.rows.textContent === "" && !after, `${closedUp.rows.textContent} ${sent(after)}`);

  // A reload whose own proof list failed is read again from the start, whatever page was shown before.
  const reset = await open();
  reset.d.node("[data-bp-next]").click();
  await settle();
  const second = reset.d.searches.shift()!;
  second.reply(200, { success: true, total: 45, items: [PROOF("page-two")] });
  await settle();
  reset.d.served.proofs = { unavailable: true };
  await reset.press(reset.button());
  const fromStart = await pressed(reset, retryOf(reset));
  t.check("unavailable default list: the retry starts at the first page", sent(fromStart) === '["","",0,20]', sent(fromStart));
}

// A full reload that drops a waiting list read and then fails gives that view its retry back; a stalled list read
// ends by itself.
async function recoveryAfterReload(open: () => Promise<Panel>) {
  {
    const w = await open();
    w.d.node("[data-bp-next]").click();
    await settle();
    w.d.searches.shift()!.reply(200, {success:true, total:45, items:[PROOF("page-2")]});
    await settle();
    w.d.served.failReads = true;
    await w.press(w.button());
    w.d.served.failReads = false;
    await w.d.answer(await w.d.open("edit"), "edit");
    const retry = () => w.rows.querySelector("[data-bp-retry]");
    await w.press(retry()!);
    const old = w.d.searches.shift()!;
    const lists = w.d.served.lists;
    w.d.served.failReads = true;
    w.d.edits.querySelector('[data-decision="approve"]')!.click();
    await settle();
    for (const fire of [...w.d.timers.values()]) fire();
    await settle();
    const button = retry();
    if (button && !button.disabled) await w.press(button);
    const again = w.d.searches.shift();
    t.check("invalidated page two can be retried without the old answer",
      w.d.served.lists === lists + 1 && old.body.offset === 20 &&
      again?.body.offset === 20 && again.body.limit === 20 &&
      w.d.posts.filter(p => p.action === "withdraw_brand_proof").length === 1,
      JSON.stringify([w.rows.textContent, w.d.timers.size, again?.body.offset]));
    old.reply(200, {success:true, total:45, items:[PROOF("stale")]});
    await settle();
    if (again) {
      again.reply(200, {success:true, total:45, items:[PROOF("current")]});
      await settle();
      t.check("only the current answer wins", w.rows.textContent.includes("current"));
    }
  }

  const retryOf = (w: Panel) => w.rows.querySelector("[data-bp-retry]");
  const filterOf = (w: Panel) => w.d.node("[data-bp-state-filter]");
  const PAGE_TWO = '["halaman","granted",20,20]';
  const sent = (request: any) => request ? JSON.stringify([request.body.query, request.body.state, request.body.offset, request.body.limit]) : "none";
  const items = async (request: any, names: string[], status = 200) => {
    request.reply(status, status === 200 ? { success: true, total: 45, items: names.map((name) => PROOF(name)) } : { success: false, error: "ADMIN_REQUIRED" });
    await settle();
  };
  const expire = async (w: Panel) => {
    for (const fire of [...w.d.timers.values()]) fire();
    await settle();
  };
  const press = async (w: Panel) => {
    w.d.searches.length = 0;
    const button = retryOf(w);
    if (button && !button.disabled) await w.press(button);
    return w.d.searches.shift();
  };
  const waiting = (w: Panel) => !retryOf(w) && w.rows.textContent.includes("Memuat");
  // Page two of a filtered list, withdrawn from, its refresh failed, and "Coba lagi" pressed: one read is out.
  const retrying = async () => {
    const w = await open();
    filterOf(w).value = "granted";
    await items(await w.search("halaman"), ["first"]);
    w.d.node("[data-bp-next]").click();
    await settle();
    await items(w.d.searches.shift()!, ["page-2"]);
    w.d.served.failReads = true;
    await w.press(w.button());
    w.d.served.failReads = false;
    await w.d.answer(await w.d.open("edit"), "edit");
    const out = (await press(w))!;
    return { w, out };
  };
  const otherReload = async (w: Panel, mode: "fail" | "hold" | "succeed") => {
    w.d.served.failReads = mode === "fail";
    w.d.served.holdReads = mode === "hold";
    w.d.edits.querySelector('[data-decision="approve"]')!.click();
    await settle();
    w.d.served.failReads = false;
    w.d.served.holdReads = false;
  };
  const failHeld = async (w: Panel) => {
    w.d.reads.shift()!.reply(500, { success: false });
    await settle();
  };
  const once = (w: Panel) => w.d.posts.filter((post) => post.action === "withdraw_brand_proof").length === 1;

  // The stale answer may arrive before the reload fails, after it, or never.
  for (const order of ["answer first", "failure first", "never answered"]) {
    const { w, out } = await retrying();
    await otherReload(w, "hold");
    if (order === "answer first") await items(out, ["stale"]);
    await failHeld(w);
    if (order === "failure first") await items(out, ["stale"]);
    t.check(`${order}: the retry is back and no stale row is shown`, retryOf(w)?.disabled === false && !w.rows.textContent.includes("stale"), w.rows.textContent);
    const again = await press(w);
    t.check(`${order}: it sends the same page`, sent(out) === PAGE_TWO && sent(again) === PAGE_TWO, `${sent(out)} ${sent(again)}`);
    if (again) await items(again, ["current"]);
    await expire(w);
    t.check(`${order}: one withdrawal, the current rows and no timer left`,
      once(w) && w.rows.textContent.includes("current") && !w.rows.textContent.includes("stale") && w.d.timers.size === 0, `${w.d.timers.size} ${w.rows.textContent}`);
  }

  // No second reload: the list read itself stalls, in the request or in the body.
  for (const stall of ["request", "body"]) {
    const { w, out } = await retrying();
    if (stall === "body") {
      out.reply(200, new Promise(() => {}));
      await settle();
    }
    await expire(w);
    t.check(`stalled ${stall}: the read ends with a retry, a message and an abort`,
      retryOf(w)?.disabled === false && w.d.status.textContent.includes("tidak merespons") && out.signal?.aborted === true && w.d.timers.size === 0,
      `${w.rows.textContent} | ${w.d.status.textContent}`);
    const again = await press(w);
    t.check(`stalled ${stall}: the retry sends the same page`, sent(again) === PAGE_TWO, sent(again));
    if (again) await items(again, ["current"]);
    const status = w.d.status.textContent;
    if (stall === "request") await items(out, ["stale"]);
    t.check(`stalled ${stall}: nothing late is shown`, w.rows.textContent.includes("current") && !w.rows.textContent.includes("stale") && w.d.status.textContent === status && once(w), w.rows.textContent);
  }

  // The sign-in headers stall: after the limit nothing is sent.
  {
    const { w, out } = await retrying();
    await items(out, ["page-2"]);
    w.d.served.holdHeaders = true;
    w.d.searches.length = 0;
    w.d.node("[data-bp-search-btn]").click();
    await settle();
    await expire(w);
    w.d.served.holdHeaders = false;
    for (const release of w.d.headers.splice(0)) release();
    await settle();
    t.check("stalled sign-in headers: a retry is offered and no list request is sent afterwards",
      retryOf(w)?.disabled === false && w.d.searches.length === 0 && w.d.timers.size === 0, `${w.d.searches.length} ${w.rows.textContent}`);
  }

  // Only the list read has the limit: a withdrawal is never cut off or repeated.
  {
    const w = await open();
    w.d.served.holdWithdrawal = true;
    await w.press(w.button());
    t.check("a withdrawal has no time limit", w.d.timers.size === 0 && w.d.held.length === 1, String(w.d.timers.size));
  }

  // A newer search sent while the other reload is out is not touched by that reload's failure.
  {
    const { w, out } = await retrying();
    await otherReload(w, "hold");
    w.query.value = "baru";
    filterOf(w).value = "expired";
    for (const change of filterOf(w).listeners.change) change({});
    await settle();
    const newer = w.d.searches.shift()!;
    await failHeld(w);
    t.check("an older reload's failure leaves a newer search loading", waiting(w) && filterOf(w).value === "expired", w.rows.textContent);
    await items(out, ["stale"]);
    await items(newer, ["newer"]);
    t.check("and the newer answer is shown", w.rows.textContent.includes("newer") && !w.rows.textContent.includes("stale"), w.rows.textContent);
  }

  // The reload succeeds, the sign-in changes, or the admin grant is really gone.
  {
    const { w, out } = await retrying();
    await otherReload(w, "succeed");
    await items(out, ["stale"]);
    t.check("a successful reload replaces the waiting view", w.rows.textContent.includes("default-proof") && !w.rows.textContent.includes("stale") && !retryOf(w), w.rows.textContent);
  }
  {
    const { w, out } = await retrying();
    await otherReload(w, "hold");
    w.d.session.user = "someone-else";
    await failHeld(w);
    await items(out, ["stale"]);
    await expire(w);
    t.check("another sign-in: the dashboard closes and nothing comes back",
      w.section.hidden === true && w.rows.textContent === "" && w.d.served.reloads === 1 && w.d.timers.size === 0, w.rows.textContent);
  }
  for (const when of ["while the reload is out", "after the retry is back"]) {
    let { w, out } = await retrying();
    await otherReload(w, "hold");
    if (when === "after the retry is back") {
      await failHeld(w);
      out = (await press(w))!;
    }
    if (out) await items(out, [], 403);
    if (when === "while the reload is out") await failHeld(w);
    t.check(`a refusal ${when} closes the dashboard`, Boolean(out) && w.section.hidden === true && w.rows.textContent === "" && w.d.served.reloads === 1, w.rows.textContent);
  }

  // The withdrawal's own reload drops a read that never answers: the warning stays beside a working retry.
  {
    const w = await open();
    w.d.served.holdWithdrawal = true;
    w.d.served.failReads = true;
    await w.press(w.button());
    const first = await w.search("satu");
    first.reply(500, { success: false });
    await settle();
    await w.search("dua");
    w.d.held.shift()!.reply(200, { success: true });
    await settle();
    t.check("own reload drops an unanswered read: the warning and an enabled retry",
      w.rows.textContent.includes("belum bisa dimuat ulang") && retryOf(w)?.disabled === false, w.rows.textContent);
    t.check("own reload drops an unanswered read: the retry sends it", sent(await press(w)) === '["dua","",0,20]', w.rows.textContent);
  }
}

// A refusal outlives a newer search and an unfinished or failed reload, but not the dashboard it was sent from.
async function refusalLifetime(open: (options?: { noAbort?: boolean }) => Promise<Panel>, closed: (label: string, w: Panel) => void) {
  const messages: Record<number, string> = {
    401: "Sesi login kedaluwarsa. Gunakan Ganti akun di atas untuk masuk lagi.",
    403: "Akses admin Anda sudah berubah. Data dashboard ditutup.",
  };
  const selected = (w: Panel) => w.d.body.textContent.includes("private-claim-marker");
  const opened = async () => {
    const w = await open();
    await w.d.answer(await w.d.open("claim"), "claim");
    t.check("lifetime: the claim detail is open", selected(w));
    return w;
  };
  // A list read and the one timer it started.
  const send = async (w: Panel, text: string) => {
    const before = new Set(w.d.timers.keys());
    const request = await w.search(text);
    const own = [...w.d.timers.keys()].filter((id) => !before.has(id));
    t.check(`lifetime: the read "${text}" starts one timer`, own.length === 1, String(own.length));
    return { request, timer: own[0] };
  };
  const expire = async (w: Panel) => {
    for (const fire of [...w.d.timers.values()]) fire();
    await settle();
  };
  const held = () => {
    let release!: (value: unknown) => void;
    const body = new Promise((resolve) => { release = resolve; });
    return { body, release };
  };
  const answerFor = { success: [200, { success: true, total: 1, items: [PROOF("late-admin-proof")] }], failure: [500, { success: false }] } as const;

  for (const status of [401, 403]) {
    for (const setup of ["newer search", "failed reload", "held reload"]) {
      for (const follow of ["success", "failure", "refusal"] as const) {
        const label = `${status} ${setup}, then ${follow}`;
        const w = await opened();
        const first = await send(w, "lama");
        w.d.served.failReads = setup === "failed reload";
        w.d.served.holdReads = setup === "held reload";
        if (setup !== "newer search") await w.press(w.button());
        w.d.served.failReads = false;
        w.d.served.holdReads = false;
        const newer = await send(w, "baru");
        const reads = w.d.served.listReads;
        const refusedBody = held();
        first.request.reply(status, refusedBody.body);
        await settle();
        closed(`${label}, at status`, w);
        t.check(`${label}: detail cleared, panels locked and the refused timer gone at status`,
          !selected(w) && !w.d.timers.has(first.timer) && w.d.node("[data-dashboard-protected]").getAttribute("data-dashboard-protected") === "locked");
        const message = w.d.status.textContent;
        t.check(`${label}: the fixed message is shown`, message === messages[status], message);
        const [code, data] = follow === "refusal" ? [status, { success: false }] : answerFor[follow];
        newer.request.reply(code, data);
        w.d.reads.shift()?.reply(code, data);
        await settle();
        refusedBody.release({ success: false });
        await expire(w);
        closed(`${label}, at the end`, w);
        t.check(`${label}: no body read, late message, detail or timer`,
          w.d.served.listReads === reads && w.d.status.textContent === message && !selected(w) && w.d.timers.size === 0
          && first.request.signal?.aborted === true,
          `${w.d.served.listReads - reads} ${w.d.status.textContent} ${w.d.timers.size}`);
      }
    }

    // A replaced dashboard is left alone, whether the old read is refused, succeeds or finds another sign-in.
    for (const late of ["refusal", "success", "refusal after another sign-in", "success after another sign-in"]) {
      const label = `${status} replaced, old ${late}`;
      const w = await opened();
      const old = await send(w, "lama");
      await w.press(w.button());
      await w.d.answer(await w.d.open("claim"), "claim");
      if (late.includes("sign-in")) w.d.session.user = "someone-else";
      const before = { rows: w.rows.textContent, status: w.d.status.textContent, reads: w.d.served.listReads };
      old.request.reply(late.startsWith("refusal") ? status : 200, late.startsWith("refusal") ? held().body : answerFor.success[1]);
      await settle();
      t.check(`${label}: the replacement is untouched and the old body unread`,
        w.d.served.reloads === 0 && w.section.hidden === false && w.rows.textContent === before.rows && selected(w)
        && w.d.status.textContent === before.status && w.d.served.listReads === before.reads && w.d.timers.size === 0
        && old.request.signal?.aborted === true,
        `${w.d.served.reloads} ${w.d.status.textContent} ${w.d.served.listReads - before.reads} ${w.d.timers.size}`);
    }

    // The status alone decides, whatever the body says or lacks.
    for (const data of [null, answerFor.success[1]]) {
      const w = await opened();
      const read = await send(w, "isi");
      read.request.reply(status, data);
      await settle();
      closed(`${status} with ${data ? "a contradictory" : "an empty"} body`, w);
      t.check(`${status}: detail cleared and the body unread`, !selected(w) && w.d.served.listReads === 0, String(w.d.served.listReads));
    }

    // A status that first arrives after the time limit has no effect.
    const w = await opened();
    const late = await send(w, "terlambat");
    await expire(w);
    const message = w.d.status.textContent;
    late.request.reply(status, { success: false });
    await settle();
    t.check(`${status} after expiry: the retry stays and nothing closes`,
      w.d.served.reloads === 0 && Boolean(w.rows.querySelector("[data-bp-retry]")) && selected(w)
      && w.d.status.textContent === message && w.d.served.listReads === 0, `${w.d.served.reloads} ${w.d.status.textContent}`);
  }

  await discardedBodies(open, opened, send, expire, closed);

  // A read still waiting for its sign-in headers when its dashboard is replaced is never sent.
  const w = await open();
  w.d.served.holdHeaders = true;
  await w.search("menunggu");
  w.d.served.holdHeaders = false;
  await w.press(w.button());
  const status = w.d.status.textContent;
  for (const release of w.d.headers.splice(0)) release();
  await settle();
  t.check("replaced before the headers arrive: no list request, no close and no timer",
    w.d.searches.length === 0 && w.d.served.reloads === 0 && w.d.status.textContent === status && w.d.timers.size === 0, `${w.d.searches.length} ${w.d.timers.size}`);
}

// A list answer that is dropped unread has its transfer stopped, not left open once the timer is gone.
async function discardedBodies(
  open: (options?: { noAbort?: boolean }) => Promise<Panel>,
  opened: () => Promise<Panel>,
  send: (w: Panel, text: string) => Promise<{ request: any; timer: number }>,
  expire: (w: Panel) => Promise<void>,
  closed: (label: string, w: Panel) => void,
) {
  // Headers with an open stream. Cancellation is the signal the dashboard supplied, or a cancel of the stream.
  const stalled = (status: number, signal?: AbortSignal) => {
    const state = { live: true, reads: 0 };
    let producer!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(c) { producer = c; },
      cancel() { state.live = false; },
    });
    const abort = () => {
      if (state.live) {
        state.live = false;
        producer.error(new Error("abort"));
      }
    };
    signal?.addEventListener("abort", abort, { once: true });
    const done = () => {
      signal?.removeEventListener("abort", abort);
      if (state.live) producer.close();
    };
    const response = new Response(stream, { status });
    // Cancelling also marks a body as used, so reading is counted apart from that.
    for (const method of ["text", "json"] as const) {
      const read = response[method].bind(response);
      response[method] = () => (state.reads += 1, read());
    }
    return { state, done, response };
  };

  for (const status of [200, 500, 401, 403]) {
    const w = await opened();
    const old = await send(w, "lama");
    await w.press(w.button());
    await w.d.answer(await w.d.open("claim"), "claim");
    const answer = stalled(status, old.request.signal);
    try {
      old.request.reply(status, answer.response);
      await settle();
      await expire(w);
      t.check(`replaced, held ${status}: the discarded transfer is stopped`, !answer.state.live && old.request.signal.aborted === true);
      t.check(`replaced, held ${status}: no body read or remaining timer`, !answer.response.bodyUsed && w.d.timers.size === 0);
      t.check(`replaced, held ${status}: the replacement survives`,
        w.d.served.reloads === 0 && w.d.body.textContent.includes("private-claim-marker"));
    } finally {
      answer.done();
    }
  }

  // Another sign-in while the sending dashboard is still on screen: it closes once and the answer is released.
  for (const status of [200, 500, 401, 403]) {
    const label = `another sign-in, current ${status}`;
    const w = await opened();
    const read = await send(w, "ganti");
    const answer = stalled(status, read.request.signal);
    try {
      w.d.session.user = "someone-else";
      read.request.reply(status, answer.response);
      await settle();
      closed(label, w);
      t.check(`${label}: the transfer is stopped, the body unread and no timer left`,
        !answer.state.live && read.request.signal.aborted === true && !answer.response.bodyUsed && w.d.timers.size === 0);
      t.check(`${label}: the detail is cleared`, !w.d.body.textContent.includes("private-claim-marker"));
    } finally {
      answer.done();
    }
  }

  // Control: a current answer that is read is never cancelled.
  {
    const w = await opened();
    const read = await send(w, "baik");
    read.request.reply(200, { success: true, total: 1, items: [PROOF("current-proof")] });
    await settle();
    t.check("a current 200 is shown and not cancelled",
      w.rows.textContent.includes("current-proof") && read.request.signal.aborted === false && w.d.timers.size === 0, w.rows.textContent);
  }

  // Without AbortController the unread stream itself is cancelled.
  {
    const w = await open({ noAbort: true });
    const old = await send(w, "lama");
    await w.press(w.button());
    const answer = stalled(200);
    try {
      old.request.reply(200, answer.response);
      await settle();
      t.check("no AbortController: the unread body is cancelled",
        old.request.signal === undefined && !answer.state.live && answer.state.reads === 0 && w.d.timers.size === 0);
    } finally {
      answer.done();
    }
  }
}

async function main() {
  await staleRows();
  await reverseOrder();
  await proofPanel();
  await lostAdmin();
  await changedVersion();
  await failures();
  t.done();
}
main();
