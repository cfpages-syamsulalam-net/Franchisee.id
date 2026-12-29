// B01 — the dashboard sends summaries only; one selected record loads after its own grant and version check; the
// browser drops everything that belongs to an earlier sign-in.
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { counter, d1, makeDb, snapshot } from "./_review-fixture";

const SITE = "site_franchisee_id";
let identity: any;
const authPath = require.resolve("../functions/_clerk-auth.js");
const realAuth = require(authPath);
require.cache[authPath]!.exports = { ...realAuth, requireD1User: async () => identity, requireD1UserFast: async () => identity };

const { onRequestGet, onRequestPost } = require("../functions/dashboard-data.js");
const { check, done } = counter();

const users = {
  staff: { id: "s", roles: [{ role: "staff", scope_type: "site", scope_id: SITE, site_id: SITE }] },
  admin: { id: "s", roles: [{ role: "admin", scope_type: "site", scope_id: SITE, site_id: SITE }] },
  network: { id: "v", roles: [{ role: "admin", scope_type: "network", scope_id: "network" }] },
};

// Every marker is a private value that only a selected-record detail may carry.
const MARKERS = [
  "sample-draft-message", "private-edit", "private-payer", "private-nib", "private-applicant@example.invalid",
  "private-evidence", "private-report", "private-mail", "private-note", "private-body",
];

function seed() {
  const db = makeDb();
  db.exec(`
    INSERT INTO network_sites(id,domain,name,site_type) VALUES ('s2','other.invalid','other','franchisor');
    INSERT INTO users(id,clerk_user_id,primary_email) VALUES ('u','u1','private-applicant@example.invalid'),('v','v1','two@example.invalid'),('s','s1','staff@example.invalid');
    INSERT INTO franchisor_profiles(id,user_id,company_name,nib_number) VALUES ('fp','u','Company','private-nib');
    INSERT INTO franchises(id,brand_name,slug,source_site_id,status,source_sheet,owner_user_id,phone,franchisor_profile_id) VALUES
      ('a','Alpha','alpha','${SITE}','free','FRANCHISOR','u','081200000001',NULL),
      ('b','Beta','beta','${SITE}','pending_review','FRANCHISOR',NULL,'081200000002','fp'),
      ('c','Gamma','gamma','${SITE}','unclaimed','UNCLAIMED',NULL,'081200000003',NULL);
    INSERT INTO franchise_site_publications(id,franchise_id,site_id,slug,publication_status) VALUES
      ('pa','a','${SITE}','alpha','published'),('pb','b','${SITE}','beta','draft'),('pc','c','${SITE}','gamma','published');
    INSERT INTO franchise_submission_reviews(id,franchise_id,applicant_user_id) VALUES ('rb','b','u');
    INSERT INTO franchise_claims(id,franchise_id,claimant_user_id,source_site_id,status,evidence_text) VALUES ('cc','c','u','${SITE}','pending','private-evidence');
    INSERT INTO listing_reports(id,site_id,franchise_id,publication_id,reason,detail,created_at) VALUES ('lr','${SITE}','a','pa','lainnya','private-report',CURRENT_TIMESTAMP);
    INSERT INTO listing_edit_suggestions(id,franchise_id,suggested_by_user_id,field_name,suggested_value) VALUES ('es','a','u','json_diff','{"phone":"private-edit"}');
    INSERT INTO premium_orders(id,user_id,franchise_id,unique_code,payable_amount,expires_at,status) VALUES ('o','u','a',1,3000001,datetime('now','+1 day'),'confirmation_submitted');
    INSERT INTO premium_payment_confirmations(id,order_id,user_id,franchise_id,submitted_amount,payer_name,notes) VALUES ('pc1','o','u','a',3000001,'private-payer','private-note');
    INSERT INTO notification_email_queue(id,user_id,to_email,subject,body_text,body_html,category) VALUES ('m','u','private-mail@example.invalid','private-mail subject','private-body','private-body','premium');
  `);
  return db;
}

async function get(db: any, query = "") {
  const response = await onRequestGet({ request: new Request("https://local.invalid/dashboard-data" + query), env: { franchise_db: d1(db) } });
  const text = await response.text();
  return { status: response.status, text, body: JSON.parse(text), cache: response.headers.get("Cache-Control") };
}

const detailQuery = (kind: string, row: any) =>
  `?detail_kind=${kind}&detail_id=${encodeURIComponent(row.id)}&detail_version=${encodeURIComponent(row.version)}`;

const leaked = (text: string) => MARKERS.filter((marker) => text.includes(marker));

async function serverChecks() {
  const db = seed();
  const computed = seed();
  db.exec(`INSERT INTO franchise_quality_checks(id,franchise_id,site_id,check_type,message) VALUES
    ('q1','b','${SITE}','missing_image','sample-draft-message'),('q2','a','${SITE}','missing_image','sample-draft-message')`);
  for (const [path, source] of [["persisted", db], ["computed", computed]] as const) {
    for (const role of ["staff", "admin", "network"] as const) {
      identity = users[role];
      const result = await get(source);
      check(`${path} ${role} summary carries no private value`, result.status === 200 && !leaked(result.text).length, leaked(result.text).join(","));
      const quality = (result.body.data_quality || []).map((row: any) => row.id);
      if (role === "staff") check(`${path} staff quality is public listings only`, quality.length > 0 && !quality.includes("b"), quality.join(","));
      else check(`${path} ${role} quality keeps drafts`, quality.includes("b"), quality.join(","));
    }
  }
  computed.close();

  identity = users.staff;
  const staff = await get(db);
  const outreach = (staff.body.outreach_queue || []).map((row: any) => row.id);
  check("staff outreach is public listings only", outreach.includes("c") && !outreach.includes("b"), outreach.join(","));

  identity = users.network;
  const lists = (await get(db)).body;
  const rows: Record<string, any> = {
    brand: lists.pending_brand_submissions.pending[0],
    claim: lists.pending_claims.pending[0],
    report: lists.listing_reports.pending[0],
    edit: lists.edit_suggestions.pending[0],
    payment: lists.pending_premium_payments[0],
    email: lists.premium_operations.email_queue_rows[0],
  };
  const expected: Record<string, string> = {
    brand: "private-nib", claim: "private-evidence", report: "private-report",
    edit: "private-edit", payment: "private-payer", email: "private-mail",
  };
  for (const [kind, row] of Object.entries(rows)) {
    check(`${kind} list row has id, kind, title and version`, Boolean(row?.id && row.kind === kind && row.version), JSON.stringify(row));
    if (!row?.version) continue;
    const detail = await get(db, detailQuery(kind, row));
    check(`${kind} selected detail loads`, detail.status === 200 && detail.text.includes(expected[kind]) && detail.body.detail?.row_version === row.version && detail.cache === "no-store", `status=${detail.status}`);
  }
  for (const cursor of ["brand_cursor", "exception_cursor", "claim_cursor", "report_cursor", "hold_cursor"]) {
    const page = await get(db, `?${cursor}=${encodeURIComponent("2000-01-01 00:00:00|a")}`);
    check(`page by ${cursor} carries no private value`, page.status === 200 && !leaked(page.text).length, leaked(page.text).join(","));
  }

  if (rows.payment?.version) {
    identity = users.admin;
    for (const kind of ["payment", "email"]) {
      const denied = await get(db, detailQuery(kind, rows[kind]));
      check(`site admin denied ${kind} detail`, denied.status === 403 && denied.body.error === "DETAIL_DENIED" && !leaked(denied.text).length && denied.cache === "no-store");
    }
    identity = users.staff;
    const denied = await get(db, detailQuery("brand", rows.brand));
    check("staff denied brand detail", denied.status === 403 && !leaked(denied.text).length);

    identity = users.network;
    const malformed = await get(db, "?detail_kind=brand&detail_id=rb&detail_version=nope");
    check("malformed detail request refused", malformed.status === 400 && malformed.cache === "no-store");
    const missing = await get(db, detailQuery("claim", { id: "none", version: rows.claim.version }));
    check("unknown record reported unavailable", missing.status === 404 && missing.body.error === "DETAIL_UNAVAILABLE");
    db.exec("UPDATE franchise_claims SET status='cancelled' WHERE id='cc'");
    const changed = await get(db, detailQuery("claim", rows.claim));
    check("changed record refused", changed.status === 409 && changed.body.error === "DETAIL_CHANGED" && !leaked(changed.text).length);
    const otherSite = seed();
    otherSite.exec("UPDATE franchises SET source_site_id='s2' WHERE id='b'");
    const moved = await get(otherSite, detailQuery("brand", rows.brand));
    check("record outside this site unavailable", moved.status !== 200 && !leaked(moved.text).length, `status=${moved.status}`);
    otherSite.close();
  }

  // Staff edits, including auto-approval, stay inside the public projection at snapshot and at commit.
  db.exec(`INSERT INTO staff_auto_approval_rules(id,staff_user_id,site_id,scope,is_active) VALUES ('rule','s','${SITE}','listing_suggestions',1)`);
  identity = users.staff;
  const post = async (franchiseId: string, wrapped = d1(db)) => {
    const response = await onRequestPost({
      request: new Request("https://local.invalid/dashboard-data", {
        method: "POST",
        body: JSON.stringify({ action: "suggest_edit", franchise_id: franchiseId, changes: { category: "Changed" }, reason: "check" }),
      }),
      env: { franchise_db: wrapped },
    });
    return response.status;
  };
  let before = snapshot(db);
  const draft = await post("b");
  check("staff cannot edit a draft", draft === 404 && snapshot(db) === before, `status=${draft}`);
  for (const [name, sql] of [
    ["listing hidden before commit", "UPDATE franchise_site_publications SET publication_status='hidden' WHERE id='pa'"],
    ["auto-approval revoked before commit", "UPDATE staff_auto_approval_rules SET is_active=0"],
    ["proposer suspended before commit", "UPDATE users SET status='suspended' WHERE id='s'"],
  ]) {
    db.exec("SAVEPOINT probe");
    let competing = "";
    const status = await post("a", d1(db, { beforeBatch: () => { db.exec(sql); competing = snapshot(db); } }));
    check(`staff edit refused: ${name}`, status === 409 && snapshot(db) === competing, `status=${status}`);
    db.exec("ROLLBACK TO probe; RELEASE probe");
  }
  const applied = await post("a");
  check("public listing edit still applies", applied === 200 && (db.prepare("SELECT category FROM franchises WHERE id='a'").get() as any).category === "Changed", `status=${applied}`);
  db.close();
}

async function browserChecks() {
  const db = seed();
  identity = users.network;
  const initial = (await get(db)).body;
  const script = readFileSync("js/dashboard-admin.js", "utf8");
  const tick = () => new Promise((resolve) => setImmediate(resolve));

  function boot() {
    const state: any = { renders: 0, rows: [] as string[], pending: [] as Array<(body?: any, status?: number) => void>, reloads: 0, rendered: null, options: null };
    const noop = () => {};
    const panel = { createOperations: () => ({ bind: noop, render: noop, renderPayments: noop }) };
    const clerk: any = { session: { id: "session1", status: "active" }, user: { id: "v" } };
    const window: any = {
      addEventListener: noop,
      location: { hash: "", search: "", reload: () => { state.reloads += 1; } },
      sessionStorage: { setItem: noop, getItem: noop, removeItem: noop },
      FranchiseAuth: { init: noop, clerk, getAuthHeaders: () => ({ Authorization: "test" }) },
      FranchiseDashboardAccount: { configure: noop, setSession: noop },
      FranchiseDashboardUtils: {},
      FranchiseDashboardOperations: panel,
      FranchiseDashboardOcr: panel,
      FranchiseDashboardPremium: panel,
      FranchiseDashboardReview: {
        createOperations(options: any) {
          state.options = options;
          return {
            bind: noop,
            reset: noop,
            render(data: any) { state.renders += 1; state.rendered = data; },
            // One selected record redraws its own row, never the whole panel.
            renderDetail(kind: string, id: string) { state.rows.push(`${kind}:${id}`); state.rendered = options.getDashboardState(); },
          };
        },
      },
      FranchiseFetch: { readJson: (response: any) => structuredClone(response.payload) },
      setTimeout,
      clearTimeout,
    };
    const element = { classList: { toggle: noop }, setAttribute: noop };
    const document = {
      querySelectorAll: () => [],
      querySelector: (key: string) => (["[data-dashboard-user]", "[data-dashboard-status]"].includes(key) ? element : null),
      addEventListener: noop,
    };
    const fetch = () => new Promise((resolve) => {
      state.pending.push((payload: any = initial, status = 200) => resolve({ status, ok: status < 400, payload }));
    });
    runInNewContext(script, { window, document, sessionStorage: window.sessionStorage, URLSearchParams, fetch });
    state.clerk = clerk;
    state.answer = async (payload?: any, status?: number) => {
      await tick();
      state.pending.shift()?.(payload, status);
      await tick();
    };
    state.switchAccount = () => { clerk.user = { id: "next" }; clerk.session = { id: "session2", status: "active" }; };
    return state;
  }

  {
    const page = boot();
    await page.answer();
    check("normal boot renders once", page.renders === 1, `renders=${page.renders}`);
  }
  {
    const page = boot();
    await tick();
    page.clerk.user = null;
    page.clerk.session = null;
    await page.answer();
    check("logout during boot renders nothing", page.renders === 0, `renders=${page.renders}`);
  }
  for (const [name, start] of [
    ["reload", (page: any) => page.options.reloadDashboard()],
    ["brand page", (page: any) => page.options.loadMoreBrands("cursor")],
    ["exception page", (page: any) => page.options.loadMoreExceptions("cursor")],
    ["claim page", (page: any) => page.options.loadMoreClaims("cursor")],
    ["report page", (page: any) => page.options.loadMoreReports("cursor")],
    ["hold page", (page: any) => page.options.loadMoreHolds("cursor")],
    ["selected detail", (page: any) => page.options.loadDetail("edit", "es", "rv1_0000000000000000_1")],
  ] as Array<[string, (page: any) => Promise<unknown> | undefined]>) {
    for (const outcome of ["success", "failure"]) {
      const page = boot();
      await page.answer();
      const work = start(page);
      await tick();
      page.switchAccount();
      await page.answer(outcome === "success" ? { ...initial, detail: { row_version: "x" } } : { success: false, error: "BOOM" }, outcome === "success" ? 200 : 500);
      await work;
      check(`account switch during ${name} (${outcome}) renders nothing new and reloads`, page.renders === 1 && !page.rows.length && page.reloads === 1, `renders=${page.renders} reloads=${page.reloads}`);
    }
  }
  {
    const page = boot();
    await page.answer();
    const detail = { row_version: "r1", id: "es", suggested_value: { phone: "private-edit" } };
    const work = page.options.loadDetail?.("edit", "es", "r1");
    await page.answer({ success: true, detail });
    await work;
    check("authorized detail selection renders only its row", page.renders === 1 && page.rows.join() === "edit:es" && page.rendered?.review_details?.["edit:es"]?.id === "es", `renders=${page.renders}`);
    const denied = page.options.loadDetail?.("edit", "es", "r1");
    await page.answer({ success: false, error: "DETAIL_DENIED" }, 403);
    await denied;
    check("denial closes the dashboard", page.reloads === 1 && page.renders === 1 && page.rows.length === 1, `reloads=${page.reloads}`);
  }

  // The receipt download stops at whichever await the sign-in changed.
  const operations = readFileSync("js/dashboard-operations.js", "utf8");
  const settle = async () => { for (let step = 0; step < 8; step += 1) await tick(); };
  for (const switchAt of ["never", "headers", "response", "blob"]) {
    let signedIn = true;
    let objectUrls = 0;
    const handlers: any[] = [];
    const button: any = { getAttribute: (name: string) => (name === "data-download-receipt" ? "pc1" : null), addEventListener: (_: string, fn: any) => handlers.push(fn), isConnected: true };
    const rows: any = { innerHTML: "", querySelectorAll: (selector: string) => (selector === "[data-download-receipt]" ? [button] : []) };
    const blank: any = { innerHTML: "", querySelectorAll: () => [] };
    const change = (stage: string) => { if (stage === switchAt) signedIn = false; };
    const window: any = {
      FranchiseDashboardUtils: { escapeHtml: String, escapeAttr: String, formatCurrency: String, renderActionToolbar: () => "", renderActionButton: () => "", renderActionLink: () => "" },
      FranchiseDashboardOutreach: { createOutreach: () => ({ render() {} }) },
      FranchiseAuth: { getAuthHeaders: async () => { change("headers"); return {}; } },
    };
    const context: any = {
      window,
      document: { body: { appendChild() {} }, createElement: () => ({ click() {}, remove() {} }) },
      URL: { createObjectURL: () => { objectUrls += 1; return "blob:x"; }, revokeObjectURL() {} },
      fetch: async () => { change("response"); return { ok: true, headers: { get: () => "" }, blob: async () => { change("blob"); return {}; } }; },
    };
    runInNewContext(operations, context);
    const panel = window.FranchiseDashboardOperations.createOperations({
      premiumPaymentRows: rows, publishState: blank, publicationRows: blank, leadSummary: blank, systemHealth: blank,
      isAdmin: () => true, setStatus() {}, captureSignIn: () => () => signedIn,
    });
    const summary = { id: "pc1", version: "r1" };
    panel.renderPayments?.({ pending_premium_payments: [summary], review_details: { "payment:pc1": { ...summary, row_version: "r1", confirmation_id: "pc1", proof_available: 1 } } });
    handlers[0]?.();
    await settle();
    check(`receipt download, sign-in changes at ${switchAt}`, objectUrls === (switchAt === "never" ? 1 : 0), `objectUrls=${objectUrls}`);
  }
  db.close();
}

async function main() {
  await serverChecks();
  await browserChecks();
  done();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 2;
});
