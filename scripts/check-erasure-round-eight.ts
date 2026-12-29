// Round 8, B03: erasure keeps every link it must verify, refuses changed work, ends the membership for real and
// never reports success it cannot prove. Offline, real schema, test data only.
import { counter, d1, deletionPayload, makeDb, snapshot, testActor } from "./_review-fixture";

globalThis.fetch = (async () => {
  throw new Error("offline");
}) as typeof fetch;

const { deleteAccount } = require("../functions/_profile-account.js");
const { getCurrentMembership } = require("../functions/_clerk-auth.js");
const t = counter();
const SALT = "dummy-salt";

const USERS =
  "INSERT INTO users(id,clerk_user_id,primary_email) VALUES ('u','u1','one@example.invalid'),('w','w1','two@example.invalid');";
const BRAND =
  "INSERT INTO franchises(id,brand_name,slug,source_site_id,status,owner_user_id) VALUES ('a','Alpha','alpha','site_franchisee_id','free','u');" +
  "INSERT INTO franchise_claims(id,franchise_id,claimant_user_id,status) VALUES('ca','a','u','approved');";
const OTHER_BRAND =
  "INSERT INTO franchises(id,brand_name,slug,source_site_id,status,owner_user_id) VALUES ('z','Zeta','zeta','site_franchisee_id','free','w');";
const PROFILE = "INSERT INTO franchisee_profiles(id,user_id,name,city_origin) VALUES('pf','u','profile-marker','marker-town');";
const LEAD =
  PROFILE +
  "INSERT INTO franchise_leads(id,franchisee_profile_id,name,email,message) VALUES('lead','pf','lead-marker','lead@example.invalid','lead-marker');";

async function run(seed: string, work: (db: any, D: any, one: (from: string) => number) => Promise<void>) {
  const db = makeDb();
  try {
    db.exec(USERS + seed);
    const D = d1(db);
    const one = (from: string) => Number((db.prepare(`SELECT COUNT(*) n FROM ${from}`).get() as any).n);
    await work(db, D, one);
    t.check("no foreign key violations", one("pragma_foreign_key_check") === 0);
  } catch (error: any) {
    t.check("case ran", false, error?.message);
  } finally {
    db.close();
  }
}

const erase = async (D: any) => {
  const response = await deleteAccount({ franchise_db: D, USER_BLOCK_SALT: SALT }, D, testActor(), deletionPayload());
  return { status: response.status as number, body: (await response.json()) as any };
};

async function main() {
  await run(
    OTHER_BRAND +
      LEAD +
      "INSERT INTO franchise_leads(id,franchise_id,franchisee_user_id,message) VALUES('mine','z','u','mine-marker'),('theirs','z','w','theirs');",
    async (db, D, one) => {
      const res = await erase(D);
      t.check("profile-linked and account-linked inquiries are scrubbed", res.status === 200 && !one("franchise_leads WHERE id <> 'theirs' AND (name IS NOT NULL OR email IS NOT NULL OR message IS NOT NULL)"), String(res.status));
      t.check("another person's inquiry on the same listing is unchanged", one("franchise_leads WHERE id='theirs' AND message='theirs'") === 1);
      t.check("the profile a lead points at is kept without personal values", one("franchisee_profiles WHERE id='pf' AND name IS NULL AND city_origin IS NULL") === 1);
    }
  );
  for (const [name, seed] of [
    ["another user on an owned profile", LEAD + "UPDATE franchise_leads SET franchisee_user_id='w';"],
    ["a profile owned by someone else", "INSERT INTO franchisee_profiles(id,user_id,name) VALUES('pw','w','x');INSERT INTO franchise_leads(id,franchisee_user_id,franchisee_profile_id,message) VALUES('lead','u','pw','m');"],
  ] as const) {
    await run(seed, async (db, D) => {
      const before = snapshot(db);
      t.check(`refused unchanged: ${name}`, (await erase(D)).status === 409 && snapshot(db) === before);
    });
  }

  // Audit rows about their records, written by someone else, plus a same-ID row of an unrelated type.
  const audit = (id: string, type: string, entity: string, actor = "w") =>
    `INSERT INTO audit_events(id,actor_user_id,action,entity_type,entity_id,metadata) VALUES ('${id}','${actor}','act.${id}','${type}','${entity}','marker-${id}');`;
  await run(
    BRAND +
      PROFILE +
      "INSERT INTO franchisor_profiles(id,user_id,company_name) VALUES('pr','u','company-marker');" +
      "INSERT INTO premium_orders(id,user_id,franchise_id,plan_code,unique_code,payable_amount,expires_at,status) VALUES ('o','u','a','p1',1,3,datetime('now','+1 day'),'rejected');" +
      "INSERT INTO premium_payment_confirmations(id,order_id,user_id,franchise_id,submitted_amount,review_status) VALUES('c','o','u','a',3,'rejected');" +
      "INSERT INTO franchise_subscriptions(id,franchise_id,user_id,plan_code,status,starts_at,ends_at,renewal_status,source_order_id) VALUES('s','a','u','p1','expired','2020-01-01','2021-01-01','none','o');" +
      audit("e1", "premium_payment_confirmations", "c") +
      audit("e2", "premium_orders", "o") +
      audit("e3", "franchise_subscriptions", "s") +
      audit("e4", "franchisor_profiles", "pr") +
      audit("e5", "franchisee_profiles", "pf") +
      audit("e6", "franchise_locations", "a") +
      audit("e7", "franchises", "a") +
      audit("e8", "users", "u") +
      audit("e9", "franchise_claims", "ca") +
      audit("mine", "ocr_jobs", "anything", "u") +
      audit("same", "ocr_jobs", "u"),
    async (db, D, one) => {
      const res = await erase(D);
      t.check("erasure succeeds", res.status === 200, JSON.stringify(res.body));
      t.check("audit metadata about their records is cleared", !one("audit_events WHERE id <> 'same' AND metadata IS NOT NULL"), JSON.stringify(db.prepare("SELECT id FROM audit_events WHERE id <> 'same' AND metadata IS NOT NULL").all()));
      t.check("action, entity, date and the reviewer stay", one("audit_events WHERE id LIKE 'e%' AND actor_user_id='w' AND action='act.'||id AND entity_id IS NOT NULL AND created_at IS NOT NULL") === 9);
      t.check("their own actor pointer is cleared", one("audit_events WHERE id='mine' AND actor_user_id IS NULL") === 1);
      t.check("an unrelated type with the same ID is untouched", one("audit_events WHERE id='same' AND metadata='marker-same' AND actor_user_id='w'") === 1);
    }
  );

  // A skipped scrub must be refused inside the batch and leave everything as it was.
  const skip = (table: string) => `CREATE TEMP TRIGGER skip_${table} BEFORE UPDATE ON ${table} BEGIN SELECT RAISE(IGNORE); END;`;
  const MAIL = "INSERT INTO notification_email_queue(id,user_id,to_email,subject,body_text,status) VALUES('m','u','one@example.invalid','s-marker','b-marker','sent');";
  for (const [name, seed] of [
    ["kept franchisee profile", LEAD + "UPDATE franchise_leads SET franchisee_user_id='u';" + skip("franchisee_profiles")],
    [
      "kept franchisor profile",
      "INSERT INTO franchisor_profiles(id,user_id,company_name) VALUES('pr','u','company-marker');" +
        "INSERT INTO franchises(id,brand_name,slug,source_site_id,status,franchisor_profile_id,owner_user_id) VALUES ('d','Delta','delta','site_franchisee_id','free','pr','u');" +
        skip("franchisor_profiles"),
    ],
    ["audit row", audit("x", "users", "u") + skip("audit_events")],
    ["sent mail", MAIL + skip("notification_email_queue")],
    ["inquiry", LEAD + skip("franchise_leads")],
    ["product event", OTHER_BRAND + "INSERT INTO franchise_product_events(id,franchise_id,site_id,user_id,event_type,metadata) VALUES('pe','z','site_franchisee_id','u','save','marker');" + skip("franchise_product_events")],
  ] as const) {
    await run(seed, async (db, D) => {
      const before = snapshot(db);
      const res = await erase(D);
      t.check(`skipped scrub refused and restored: ${name}`, res.status === 409 && snapshot(db) === before, String(res.status));
    });
  }
  await run(MAIL, async (_db, D, one) => {
    const res = await erase(D);
    t.check("sent mail is unlinked and emptied", res.status === 200 && one("notification_email_queue WHERE id='m' AND to_email LIKE 'deleted+%' AND subject='' AND body_text='' AND user_id IS NULL") === 1);
  });

  // Work that changed after the first look.
  const edit = (id: string) =>
    `INSERT INTO listing_edit_suggestions(id,franchise_id,suggested_by_user_id,field_name,suggested_value) VALUES('${id}','z','u','json_diff','{}');`;
  await run(OTHER_BRAND + edit("e1"), async (_db, D, one) => {
    const res = await erase(D);
    t.check("an unchanged pending edit is cancelled", res.status === 200 && one("listing_edit_suggestions WHERE id='e1' AND status='cancelled'") === 1);
  });
  const UNCLAIMED =
    "INSERT INTO franchises(id,brand_name,slug,source_site_id,status,source_sheet) VALUES ('n1','N1','n1','site_franchisee_id','unclaimed','UNCLAIMED'),('n2','N2','n2','site_franchisee_id','unclaimed','UNCLAIMED');";
  const claim = (id: string, brand: string) => `INSERT INTO franchise_claims(id,franchise_id,claimant_user_id,status) VALUES('${id}','${brand}','u','pending');`;
  for (const [name, seed, change] of [
    ["a second edit", OTHER_BRAND + edit("e1"), edit("e2")],
    ["a replacement with the same count", OTHER_BRAND + edit("e1"), "UPDATE listing_edit_suggestions SET status='cancelled' WHERE id='e1';" + edit("e2")],
    ["a reopened version", OTHER_BRAND + edit("e1"), "UPDATE listing_edit_suggestions SET updated_at='2030-01-01 00:00:00' WHERE id='e1';"],
    ["a second claim", UNCLAIMED + claim("k1", "n1"), claim("k2", "n2")],
  ] as const) {
    await run(seed, async (db, D) => {
      // Arrives after the first capture and before the planner reads the records.
      let arrived = "";
      D.hooks.beforePrepare = (sql: string) => {
        if (!arrived && sql.startsWith("SELECT id, status, primary_email FROM users")) {
          db.exec(change);
          arrived = snapshot(db);
        }
      };
      const res = await erase(D);
      t.check(`refused, competing work preserved: ${name}`, res.status === 409 && !!arrived && snapshot(db) === arrived, String(res.status));
    });
  }

  // Whatever was recorded before, a success must read as free.
  const member = (effective: string) =>
    `INSERT INTO user_membership_events(id,user_id,status,effective_at) VALUES ('old','u','premium',${effective});`;
  for (const [name, effective] of [
    ["UTC midnight with T", "strftime('%Y-%m-%dT00:00:00Z','now')"],
    ["end of today with T", "strftime('%Y-%m-%dT23:59:59Z','now')"],
    ["positive offset", "strftime('%Y-%m-%dT%H:%M:%S+14:00','now')"],
    ["same second", "datetime('now')"],
    ["future event", "datetime('now','+2 days')"],
    ["ordinary past time", "datetime('now','-1 day')"],
  ] as const) {
    await run(member(effective), async (db, D) => {
      const before = snapshot(db);
      const res = await erase(D);
      const safe = res.status === 200 ? (await getCurrentMembership(D, "u")) === "free" : res.status === 409 && snapshot(db) === before;
      t.check(`membership ends or nothing changes: ${name}`, safe, String(res.status));
      if (name === "ordinary past time") t.check("an ordinary history still erases", res.status === 200);
    });
  }

  // Replies that do not prove the commit.
  for (const [name, reply] of [
    ["empty objects", (items: any[]) => items.map(() => ({}))],
    ["empty array", () => []],
    ["sparse array", (items: any[]) => new Array(items.length)],
    ["no change count", (items: any[]) => items.map(() => ({ success: true, meta: {} }))],
    ["success false", (items: any[]) => items.map(() => ({ success: false, meta: { changes: 1 } }))],
  ] as const) {
    await run("", async (_db, D, one) => {
      D.batch = async (items: any[]) => reply(items);
      const res = await erase(D);
      t.check(`unexecuted batch is not success: ${name}`, res.status === 503 && !one("operation_events WHERE event_type='account.erased'") && one("users WHERE id='u' AND status='active'") === 1, String(res.status));
    });
  }
  await run("", async (_db, D, one) => {
    const real = D.batch;
    D.batch = async (items: any[]) => {
      await real(items);
      return [];
    };
    const first = await erase(D);
    D.batch = real;
    const again = await erase(D);
    t.check("a reply lost after the commit is proven from the records", first.status === 200 && again.status === 200, `${first.status} ${again.status}`);
    t.check("one consent and one terminal pair after retry", one("account_erasure_consents") === 1 && one("user_membership_events WHERE reason='account_deleted'") === 1 && one("user_status_events WHERE user_id='u'") === 1);
  });
  await run("CREATE TEMP TRIGGER no_log BEFORE INSERT ON operation_events BEGIN SELECT RAISE(ABORT,'log down'); END;", async (_db, D, one) => {
    const res = await erase(D);
    t.check("a failed success log does not undo or replay the erasure", res.status === 200 && one("account_erasure_consents") === 1, String(res.status));
  });

  // One progress calculation for the first answer, a lost reply and a retry.
  const JOB = "INSERT INTO asset_cleanup_outbox(id,r2_bucket,r2_key,reason,user_id) VALUES('j','franchise-assets','old/x','erasure:v1:held','u');";
  await run(JOB, async (_db, D) => {
    const first = await erase(D);
    const again = await erase(D);
    for (const [label, res] of [["first", first], ["retry", again]] as const) {
      t.check(`${label}: an older held job is reported`, res.body.media === "pending" && res.body.cleanupPending === 1 && res.body.pages === "none", JSON.stringify(res.body));
    }
  });
  await run(BRAND, async (_db, D) => {
    const res = await erase(D);
    t.check("a page without media", res.body.media === "none" && res.body.pages === "pending" && res.body.pagesPending >= 1, JSON.stringify(res.body));
  });
  await run("", async (db, D) => {
    const real = D.prepare;
    D.prepare = (sql: string) => {
      if (sql.includes("site_rebuild_requests WHERE reason")) throw new Error("count unreadable");
      return real(sql);
    };
    const res = await erase(D);
    // Media and pages are read apart: only the dimension that could not be read is unknown.
    t.check("unreadable counts are unknown, not none", res.status === 200 && res.body.pages === "unknown" && res.body.pagesPending === null && res.body.media === "none", JSON.stringify(res.body));
  });
  // Limits are in bytes: 600,000 two-byte characters pass a count of characters and break the byte budget.
  for (const [name, letter, expected] of [["plain text", "m", 200], ["two-byte characters", "é", 409], ["three-byte characters", "界", 409]] as const) {
    await run(OTHER_BRAND, async (db, D) => {
      db.prepare("INSERT INTO franchise_leads(id,franchise_id,franchisee_user_id,message) VALUES('big','z','u',?)").run(letter.repeat(letter === "界" ? 400000 : 600000));
      const before = snapshot(db);
      const res = await erase(D);
      t.check(`a binding of ${name}`, res.status === expected && (expected === 200 || snapshot(db) === before), String(res.status));
    });
  }
  t.done();
}
main();
