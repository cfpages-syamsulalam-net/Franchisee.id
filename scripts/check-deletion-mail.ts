// Account deletion against queued mail, audit copies, late notifications and pending work that changes in place.
import assert from "node:assert/strict";
import { counter, d1, deletionPayload, makeDb, snapshot, testActor } from "./_review-fixture";

const auth = require.resolve("../functions/_clerk-auth.js");
const real = require(auth);
require.cache[auth]!.exports = { ...real, requireD1User: async () => testActor(), requireD1UserFast: async () => testActor() };
globalThis.fetch = async () => { throw new Error("offline"); };
const { deleteAccount } = require("../functions/_profile-account.js");
const { handleManageNotificationEmail, handleReviewPremiumPayment } = require("../functions/_dashboard-actions.js");
const { confirmPremiumPayment } = require("../functions/_profile-premium.js");
const worker = require("../functions/_premium-email-worker.js");
const { loadDueEmails, processPremiumEmailWorker } = worker;
const notes = require("../functions/_premium-notifications.js");
const { recordProductEvent } = require("../functions/_analytics.js");
const lifecycle = require("../functions/_premium-lifecycle.js");

const ADDRESS = "one@example.invalid";
const SEED = `INSERT INTO users(id,clerk_user_id,primary_email) VALUES ('u','u1','${ADDRESS}'),('w','w1','two@example.invalid');
  INSERT INTO user_roles(id,user_id,role,scope_type,scope_id) VALUES ('role_w','w','admin','network','network');
  INSERT INTO franchises(id,brand_name,slug,source_site_id,status,owner_user_id) VALUES ('a','Alpha','alpha','site_franchisee_id','free','u'),('zed','Zeta','zeta','site_franchisee_id','free','w');
  INSERT INTO franchises(id,brand_name,slug,source_site_id,status,source_sheet) VALUES ('yyy','Why','why','site_franchisee_id','unclaimed','UNCLAIMED');
  INSERT OR IGNORE INTO network_sites(id,domain,name,site_type) VALUES ('site_franchise_id','a.invalid','a','directory'),('site_franchisor_id','b.invalid','b','franchisor'),('site_waralaba_id','c.invalid','c','waralaba');
  INSERT INTO franchise_claims(id,franchise_id,claimant_user_id,status) VALUES('ca','a','u','approved');`;
const ORDER = "INSERT INTO premium_orders(id,user_id,franchise_id,plan_code,unique_code,payable_amount,expires_at) VALUES ('one','u','a','p1',1,3000001,datetime('now','+1 day'));";
const admin = { id: "w", roles: [{ role: "admin", scope_type: "network", scope_id: "network" }] };

const mail = (id: string, more: Record<string, string> = {}) => {
  const row: Record<string, string> = { id: `'${id}'`, user_id: "'u'", to_email: `'${ADDRESS}'`, subject: "'subject'", body_text: "'body'", status: "'pending'", ...more };
  return `INSERT INTO notification_email_queue(${Object.keys(row).join(",")}) VALUES(${Object.values(row).join(",")});`;
};

const tally = counter();
type World = { db: any; D: any; n: (from: string, ...values: any[]) => number; erase: () => Promise<number>; row: (id: string) => any };

async function check(name: string, seed: string, run: (world: World) => Promise<void>) {
  const db = makeDb();
  try {
    db.exec(SEED + seed);
    const D: any = d1(db);
    const world: World = {
      db,
      D,
      n: (from, ...values) => Number(db.prepare(`SELECT COUNT(*) AS n FROM ${from}`).get(...values)!.n),
      erase: async () => (await deleteAccount({ franchise_db: D, USER_BLOCK_SALT: crypto.randomUUID() }, D, testActor(), deletionPayload())).status,
      row: (id) => db.prepare("SELECT * FROM notification_email_queue WHERE id = ?").get(id),
    };
    await run(world);
    assert.equal(world.n("pragma_foreign_key_check"), 0);
    tally.check(name, true);
  } catch (error) {
    tally.check(name, false, String((error as Error).message).replace(/\s+/g, " ").slice(0, 160));
  } finally {
    db.close();
  }
}

/** Refused, and every table is as it was. */
async function refused(world: World, status = 409) {
  const before = snapshot(world.db);
  assert.equal(await world.erase(), status);
  assert.equal(snapshot(world.db), before, "a refusal changed data");
}

/** Run `change` immediately before the erasure batch commits. */
function beforeCommit(world: World, change: string) {
  let after = "";
  world.D.hooks.beforeBatch = () => {
    if (after) return;
    world.db.exec(change);
    after = snapshot(world.db);
  };
  return () => after;
}

const actorMail = `user_id = 'u' OR to_email = '${ADDRESS}'`;
const personal = (world: World) =>
  world.n(`notification_email_queue WHERE ${actorMail}`) +
  ["premium_notifications", "premium_funnel_events", "franchise_product_events", "premium_annual_reports", "premium_grace_notifications", "premium_subscription_reminders"]
    .reduce((sum, table) => sum + world.n(`${table} WHERE user_id = 'u'`), 0);

const manage = (world: World, action: string) => handleManageNotificationEmail(world.D, admin, { email_id: "m", email_action: action });

/** One worker run against a fake provider. `reply` is what the send does. */
async function deliver(world: World, reply: (init: any) => any) {
  const offline = globalThis.fetch;
  const sends: string[] = [];
  globalThis.fetch = (async (_url: string, init: any) => {
    sends.push(init.body);
    return reply(init);
  }) as any;
  try {
    const summary = await processPremiumEmailWorker({ franchise_db: world.D, RESEND_API_KEY: "dummy-key" });
    return { summary, sends };
  } finally {
    globalThis.fetch = offline;
  }
}
const answer = (status: number, body: unknown) =>
  new Response(body instanceof Error ? "not json" : typeof body === "string" ? body : JSON.stringify(body), { status });
/** The one reply shape that says the message was not accepted. */
const validation = (message = "bad address") => ({ statusCode: 422, name: "validation_error", message });
const counts = (s: any) => [s.sent, s.failed, s.unresolved];

/** A claim belongs to the worker that made it until that worker learns what happened. */
async function liveClaims() {
  for (const [status, action] of [["pending", "cancel"], ["failed", "retry"], ["failed", "cancel"]] as const) {
    await check(`admin ${action} of a claimed ${status} row is refused`, mail("m", { status: `'${status}'` }), async (world) => {
      assert.equal((await loadDueEmails(world.D, 1)).length, 1);
      const before = snapshot(world.db);
      const response = await manage(world, action);
      assert.equal(response.status, 409);
      assert.equal((await response.json() as any).error, "EMAIL_QUEUE_CONFLICT");
      assert.equal(snapshot(world.db), before);
      assert.equal((await loadDueEmails(world.D, 1)).length, 0);
      await refused(world);
    });
    await check(`a claim between the admin read and the ${action} of a ${status} row refuses it`, mail("m", { status: `'${status}'` }), async (world) => {
      const after = beforeCommit(world, "UPDATE notification_email_queue SET locked_at = '2026-01-01 00:00:00.000' WHERE id = 'm'");
      assert.equal((await manage(world, action)).status, 409);
      assert.ok(after());
      assert.equal(snapshot(world.db), after());
    });
  }
  await check("an old claim is never taken over", mail("m", { locked_at: "datetime('now','-2 days')" }), async (world) => {
    assert.equal((await loadDueEmails(world.D, 5)).length, 0);
    assert.equal((await processPremiumEmailWorker({ franchise_db: world.D })).skipped, 0);
    const { sends } = await deliver(world, () => answer(200, { id: "p1" }));
    assert.equal(sends.length, 0);
  });
  await check("a claim without a confirmed single change is not used", mail("m"), async (world) => {
    const prepare = world.D.prepare;
    for (const reply of [{}, { success: false, meta: { changes: 1 } }, { success: true, meta: { changes: 2 } }]) {
      world.D.prepare = (sql: string) => {
        const statement = prepare(sql);
        if (sql.includes("SET locked_at = ?") || sql.includes("SET locked_at = CURRENT_TIMESTAMP")) statement.run = async () => reply;
        return statement;
      };
      assert.equal((await loadDueEmails(world.D, 1)).length, 0);
    }
  });
  await check("each claim is stamped apart", mail("m"), async (world) => {
    const stamps = new Set<string>();
    for (let i = 0; i < 3; i += 1) {
      assert.equal((await loadDueEmails(world.D, 1)).length, 1);
      stamps.add(world.row("m").locked_at);
      world.db.exec("UPDATE notification_email_queue SET locked_at = NULL WHERE id = 'm'");
    }
    assert.equal(stamps.size, 3);
  });
  await check("a confirmed send ends the claim and deletion then proceeds", mail("m"), async (world) => {
    const { summary } = await deliver(world, () => answer(200, { id: "p1" }));
    assert.deepEqual(counts(summary), [1, 0, 0]);
    const row = world.row("m");
    assert.deepEqual([row.status, row.provider_message_id, row.locked_at, row.attempt_count], ["sent", "p1", null, 1]);
    assert.equal(await world.erase(), 200);
  });
  await check("a definite refusal ends the claim and stays retryable", mail("m"), async (world) => {
    const { summary } = await deliver(world, () => answer(422, validation()));
    assert.deepEqual(counts(summary), [0, 1, 0]);
    const row = world.row("m");
    assert.deepEqual([row.status, row.locked_at, row.attempt_count, row.last_error, Boolean(row.next_attempt_at)], ["failed", null, 1, "MAIL_VALIDATION_REFUSED", true]);
    assert.equal(await world.erase(), 200);
  });
  for (const [name, reply] of [
    ["a dropped connection", () => { throw new Error("socket closed"); }],
    ["a server error", () => answer(500, { message: "x" })],
    ["a request timeout reply", () => answer(408, {})],
    ["a conflict reply", () => answer(409, {})],
    ["an accepted reply without an id", () => answer(200, {})],
    ["an unreadable accepted reply", () => answer(200, new Error("not json"))],
    ["a stalled send", () => new Promise(() => {})],
    ["a stalled reply body", () => new Response(new ReadableStream({}), { status: 200 })],
  ] as const) {
    await check(`${name} keeps the claim for reconciliation`, mail("m"), async (world) => {
      const limit = worker.mailLimits?.sendMs;
      if (worker.mailLimits) worker.mailLimits.sendMs = 100;
      let signal: AbortSignal | undefined;
      let timer: any;
      try {
        const run = deliver(world, (init) => { signal = init.signal; return reply(); });
        const result: any = await Promise.race([run, new Promise((resolve) => { timer = setTimeout(() => resolve(null), 3000); })]);
        assert.ok(result, "the send never returned");
        assert.deepEqual(counts(result.summary), [0, 0, 1]);
        if (name.startsWith("a stalled")) assert.equal(signal?.aborted, true, "the request was not cancelled");
        const row = world.row("m");
        assert.deepEqual([row.status, row.attempt_count, row.to_email], ["pending", 0, ADDRESS]);
        assert.ok(row.locked_at);
        assert.equal((await deliver(world, () => answer(200, { id: "p2" }))).sends.length, 0);
        await refused(world);
      } finally {
        clearTimeout(timer);
        if (worker.mailLimits) worker.mailLimits.sendMs = limit;
      }
    });
  }
  for (const [name, change] of [
    ["another claim", "locked_at = '2026-01-01 00:00:00.000'"],
    ["a released row", "locked_at = NULL, status = 'cancelled'"],
    ["another recipient", "to_email = 'two@example.invalid'"],
    ["another owner", "user_id = 'w'"],
    ["another status", "status = 'cancelled'"],
    ["another attempt count", "attempt_count = 2"],
  ] as const) {
    for (const [outcome, reply] of [["success", () => answer(200, { id: "late" })], ["refusal", () => answer(422, validation("no"))]] as const) {
      await check(`a late ${outcome} leaves ${name} untouched`, mail("m"), async (world) => {
        let changed = "";
        const { summary } = await deliver(world, () => {
          world.db.exec(`UPDATE notification_email_queue SET ${change} WHERE id = 'm'`);
          changed = snapshot(world.db);
          return reply();
        });
        assert.deepEqual(counts(summary), [0, 0, 1]);
        assert.equal(snapshot(world.db), changed);
      });
    }
  }
  await check("a completion that cannot be recorded is not turned into a failure", mail("m"), async (world) => {
    const prepare = world.D.prepare;
    world.D.prepare = (sql: string) => {
      const statement = prepare(sql);
      if (sql.includes("SET status = 'sent'")) statement.run = async () => { throw new Error("reply lost"); };
      return statement;
    };
    const { summary } = await deliver(world, () => answer(200, { id: "p1" }));
    assert.deepEqual(counts(summary), [0, 0, 1]);
    assert.equal(world.row("m").status, "pending");
    assert.ok(world.row("m").locked_at);
  });
}

/** Only a well-formed, confirmed reply moves a claim; anything else holds it. */
async function replyContracts() {
  const held = async (world: World, summary: any, sends: string[]) => {
    assert.deepEqual([...counts(summary), sends.length], [0, 0, 1, 1]);
    const row = world.row("m");
    assert.deepEqual([row.status, row.provider_message_id, row.attempt_count, row.last_error], ["pending", null, 0, null]);
    assert.ok(row.locked_at);
    world.db.exec("UPDATE notification_email_queue SET next_attempt_at = NULL WHERE id = 'm'");
    assert.equal((await deliver(world, () => answer(200, { id: "p2" }))).sends.length, 0);
    await refused(world);
  };
  for (const [name, status, body] of [
    ["an address as the id", 200, { id: ADDRESS }],
    ["a blank id", 200, { id: "   " }],
    ["an id with a line break", 200, { id: "p1\n" }],
    ["an array id", 200, { id: ["p1"] }],
    ["a number id", 200, { id: 7 }],
    ["an id of 129 characters", 200, { id: "a".repeat(129) }],
    ["an id with an error", 200, { id: "p1", error: "unconfirmed" }],
    ["an id with a message", 200, { id: "p1", message: "queued?" }],
    ["an id with success false", 200, { id: "p1", success: false }],
    ["an array reply", 200, [{ id: "p1" }]],
    ["invalid JSON", 200, "{id:"],
    ["an oversized reply", 200, { id: "p1", pad: "x".repeat(5000) }],
    ["a redirect", 302, { id: "p1" }],
    ["422 null", 422, "null"],
    ["422 with an id", 422, { ...validation(), id: "p1" }],
    ["422 with a message only", 422, { message: "PRIVATE_R11" }],
    ["422 without a message", 422, { name: "validation_error" }],
    ["422 with a blank message", 422, validation("  ")],
    ["422 with a success flag", 422, { ...validation(), success: true }],
    ["422 with another status inside", 422, { ...validation(), statusCode: 200 }],
    ["400 in the validation shape", 400, { ...validation(), statusCode: 400 }],
    ["a rate limit", 429, { statusCode: 429, name: "rate_limit_exceeded", message: "slow down" }],
    ["a forbidden reply", 403, { statusCode: 403, name: "validation_error", message: "key" }],
    // Raw bodies: what a whole-object parse would hide.
    ["an id with a failed status", 200, '{"id":"p1","status":"failed"}'],
    ["an id with any second member", 200, '{"id":"p1","object":"email"}'],
    ["a repeated id", 200, '{"id":null,"id":"p1"}'],
    ["a repeated id, reversed", 200, '{"id":"p1","id":null}'],
    ["an escaped repeat of id", 200, '{"id":null,"\\u0069d":"p1"}'],
    ["an escaped repeat of id, reversed", 200, '{"\\u0069d":"p1","id":"p1"}'],
    ["a nested id", 200, '{"id":{"id":"p1"}}'],
    ["text after the object", 200, '{"id":"p1"} x'],
    ["a second object", 200, '{"id":"p1"}{"id":"p2"}'],
    ["a trailing comma", 200, '{"id":"p1",}'],
    ["a missing closing brace", 200, '{"id":"p1"'],
    ["a repeated refusal status", 422, '{"statusCode":200,"statusCode":422,"name":"validation_error","message":"sample"}'],
    ["a repeated refusal status, reversed", 422, '{"statusCode":422,"statusCode":200,"name":"validation_error","message":"sample"}'],
    ["a repeated refusal name", 422, '{"name":"rate_limit","name":"validation_error","message":"sample"}'],
    ["an escaped repeat of the refusal name", 422, '{"name":"validation_error","n\\u0061me":"validation_error","message":"sample"}'],
    ["a nested refusal message", 422, '{"name":"validation_error","message":{"text":"sample"}}'],
    ["a refusal status with a leading zero", 422, '{"statusCode":0422,"name":"validation_error","message":"sample"}'],
    ["a refusal with a failed status", 422, '{"name":"validation_error","message":"sample","status":"sent"}'],
  ] as const) {
    await check(`${name} holds the claim`, mail("m"), async (world) => {
      const { summary, sends } = await deliver(world, () => answer(status, body));
      await held(world, summary, sends);
    });
  }
  for (const [name, body] of [["spaced", ' \r\n\t{ "id" : "p1" } \n'], ["escaped", '{"\\u0069d":"p\\u0031"}']] as const) {
    await check(`a ${name} sole id is a send`, mail("m"), async (world) => {
      const { summary } = await deliver(world, () => answer(200, body));
      assert.deepEqual(counts(summary), [1, 0, 0]);
      assert.equal(world.row("m").provider_message_id, "p1");
    });
  }
  await check("a spaced refusal without a status is a refusal", mail("m"), async (world) => {
    const { summary } = await deliver(world, () => answer(422, ' { "message" : "bad" ,\n "name" : "validation_error" } '));
    assert.deepEqual(counts(summary), [0, 1, 0]);
    assert.equal(world.row("m").locked_at, null);
  });
  await check("an opaque id of 128 characters is a send", mail("m"), async (world) => {
    const id = "a-_9".repeat(32);
    const { summary } = await deliver(world, () => answer(200, { id }));
    assert.deepEqual(counts(summary), [1, 0, 0]);
    assert.equal(world.row("m").provider_message_id, id);
  });
  await check("the send does not follow redirects", mail("m"), async (world) => {
    let redirect = "";
    await deliver(world, (init) => { redirect = init.redirect; return answer(200, { id: "p1" }); });
    assert.equal(redirect, "manual");
  });

  const replies: Array<[string, unknown]> = [
    ["contradictory", { success: true, error: "failed", meta: { changes: 1 } }],
    ["missing", undefined],
    ["empty", {}],
    ["failed", { success: false, meta: { changes: 1 } }],
    ["multi-row", { success: true, meta: { changes: 2 } }],
    ["mistyped", { success: true, meta: { changes: "1" } }],
    ["array", [{ success: true, meta: { changes: 1 } }]],
    ["thrown", new Error("reply lost")],
  ];
  const damage = (world: World, marker: string, reply: unknown, applied: boolean) => {
    const prepare = world.D.prepare;
    world.D.prepare = (sql: string) => {
      const statement = prepare(sql);
      if (sql.includes(marker)) {
        const run = statement.run;
        statement.run = async () => {
          if (applied) await run();
          if (reply instanceof Error) throw reply;
          return reply;
        };
      }
      return statement;
    };
    return () => { world.D.prepare = prepare; };
  };
  for (const [name, reply] of replies) {
    for (const applied of [false, true]) {
      const when = applied ? "applied" : "unapplied";
      await check(`a ${name} reply to an ${when} claim sends nothing`, mail("m"), async (world) => {
        const restore = damage(world, "SET locked_at = ?", reply, applied);
        const { summary, sends } = await deliver(world, () => answer(200, { id: "p1" }));
        restore();
        assert.deepEqual([...counts(summary), sends.length], [0, 0, 1, 0]);
        assert.equal(Boolean(world.row("m").locked_at), applied);
        if (applied) assert.equal((await deliver(world, () => answer(200, { id: "p2" }))).sends.length, 0);
      });
      for (const [outcome, response] of [["send", () => answer(200, { id: "p1" })], ["refusal", () => answer(422, validation())]] as const) {
        await check(`a ${name} reply to an ${when} ${outcome} record is unresolved`, mail("m"), async (world) => {
          damage(world, outcome === "send" ? "SET status = 'sent'" : "SET status = 'failed'", reply, applied);
          const { summary } = await deliver(world, response);
          assert.deepEqual(counts(summary), [0, 0, 1]);
          assert.equal(world.row("m").status, applied ? (outcome === "send" ? "sent" : "failed") : "pending");
          assert.equal(Boolean(world.row("m").locked_at), !applied);
        });
      }
    }
  }
  await check("a claim that lost its race is skipped, not unresolved", mail("m"), async (world) => {
    damage(world, "SET locked_at = ?", { success: true, meta: { changes: 0 } }, false);
    const { summary, sends } = await deliver(world, () => answer(200, { id: "p1" }));
    assert.deepEqual([summary.attempted, summary.unresolved, sends.length], [0, 0, 0]);
  });
  await check("deletion during a contradictory claim leaves nothing to send", mail("m"), async (world) => {
    const prepare = world.D.prepare;
    world.D.prepare = (sql: string) => {
      const statement = prepare(sql);
      if (sql.includes("SET locked_at = ?")) statement.run = async () => {
        assert.equal(await world.erase(), 200);
        return { success: true, error: "failed", meta: { changes: 1 } };
      };
      return statement;
    };
    const { sends } = await deliver(world, () => answer(200, { id: "p1" }));
    assert.equal(sends.length, 0);
  });

  const good = { id: "m", user_id: "u", to_email: ADDRESS, subject: "s", body_text: "b", body_html: null, category: "general", status: "pending", attempt_count: 0, updated_at: "2026-01-01 00:00:00" };
  const { body_text: _dropped, ...short } = good;
  for (const [name, envelope] of [
    ["no reply object", undefined],
    ["no success flag", { results: [good] }],
    ["a failed flag", { success: false, results: [good] }],
    ["an error", { success: true, error: "x", results: [good] }],
    ["no rows", { success: true }],
    ["more rows than asked", { success: true, results: Array.from({ length: 21 }, (_, i) => ({ ...good, id: `m${i}` })) }],
    ["a repeated row", { success: true, results: [good, good] }],
    ["a missing column", { success: true, results: [short] }],
    ["an unsendable status", { success: true, results: [{ ...good, status: "sent" }] }],
    ["a text attempt count", { success: true, results: [{ ...good, attempt_count: "0" }] }],
    ["a blank recipient", { success: true, results: [{ ...good, to_email: " " }] }],
    ["a good row after a bad one", { success: true, results: [{ ...good, id: "x", subject: 1 }, good] }],
  ] as const) {
    await check(`a queue read with ${name} fails before any claim`, mail("m"), async (world) => {
      const prepare = world.D.prepare;
      world.D.prepare = (sql: string) => {
        const statement = prepare(sql);
        if (/^\s*SELECT id, user_id/.test(sql)) statement.all = async () => envelope;
        return statement;
      };
      const before = snapshot(world.db);
      await assert.rejects(deliver(world, () => answer(200, { id: "p1" })), (error: any) => error.code === "MAIL_QUEUE_UNREADABLE");
      assert.equal(snapshot(world.db), before);
    });
  }
  for (const status of ["pending", "failed"]) {
    await check(`an acknowledged ${status} row is never due again`, mail("m", { status: `'${status}'`, provider_message_id: "'p0'" }), async (world) => {
      assert.equal((await loadDueEmails(world.D, 5)).length, 0);
      assert.equal((await processPremiumEmailWorker({ franchise_db: world.D })).skipped, 0);
    });
  }
  for (const [name, value, expected] of [
    ["an address", `'${ADDRESS}'`, 409],
    ["a blank", "'  '", 409],
    ["an empty", "''", 409],
    ["an overlong", `'${"a".repeat(129)}'`, 409],
    ["a valid", "'49a3999c-0ce1-4ea6-ab68-afcd6dc2e794'", 200],
    ["no", "NULL", 200],
  ] as const) {
    await check(`deletion with ${name} retained provider id answers ${expected}`, mail("m", { status: "'sent'", provider_message_id: value }), async (world) => {
      if (expected === 200) assert.equal(await world.erase(), 200);
      else await refused(world);
    });
  }
}

async function main() {
  await replyContracts();
  // Whose mail and grants these are.
  await check("mail to their address owned by another account refuses", mail("m", { user_id: "'w'" }), refused);
  await check("a grant applied to another account refuses",
    `INSERT INTO email_role_grants(id,email,email_normalized,role,applied_user_id) VALUES('g','${ADDRESS}','${ADDRESS}','staff','w');`, refused);
  await check("unassigned and own mail and grants are cleared",
    mail("m") + mail("m2", { user_id: "NULL" }) +
    `INSERT INTO email_role_grants(id,email,email_normalized,role) VALUES('g','${ADDRESS}','${ADDRESS}','staff');`, async (world) => {
    assert.equal(await world.erase(), 200);
    assert.equal(world.n(`notification_email_queue WHERE ${actorMail}`), 0);
    assert.equal(world.n("notification_email_queue WHERE status = 'cancelled' AND subject = ''"), 2);
    assert.equal(world.n("email_role_grants WHERE email_normalized = ?", ADDRESS), 0);
  });
  await check("mail reassigned before commit refuses", mail("m", { user_id: "NULL" }), async (world) => {
    const after = beforeCommit(world, "UPDATE notification_email_queue SET user_id = 'w' WHERE id = 'm'");
    assert.equal(await world.erase(), 409);
    assert.ok(after());
    assert.equal(snapshot(world.db), after());
  });
  await check("a primary address that moves between the two actor reads refuses", mail("m"), async (world) => {
    let moved = "";
    world.D.hooks.beforePrepare = (sql: string) => {
      if (moved || !sql.includes("SELECT 'actor' AS g")) return;
      world.db.exec("UPDATE users SET primary_email = 'moved@example.invalid' WHERE id = 'u'");
      moved = snapshot(world.db);
    };
    assert.equal(await world.erase(), 409);
    assert.equal(snapshot(world.db), moved);
  });

  // Delivery state.
  for (const status of ["pending", "failed", "sent", "cancelled"]) {
    await check(`a delivery lock on a ${status} row refuses`, mail("m", { status: `'${status}'`, locked_at: "CURRENT_TIMESTAMP" }), refused);
  }
  for (const status of ["pending", "failed"]) {
    await check(`a provider acknowledgement on a ${status} row refuses`, mail("m", { status: `'${status}'`, provider_message_id: "'p1'" }), refused);
    await check(`an unsent ${status} row is cancelled and never due again`, mail("m", { status: `'${status}'`, next_attempt_at: "CURRENT_TIMESTAMP" }), async (world) => {
      assert.equal(await world.erase(), 200);
      const row = world.row("m");
      assert.deepEqual([row.status, row.next_attempt_at, row.subject, row.body_text, row.user_id], ["cancelled", null, "", "", null]);
      assert.equal((await loadDueEmails(world.D, 10)).length, 0);
    });
  }
  await check("sent history stays sent", mail("m", { status: "'sent'", provider_message_id: "'p1'", sent_at: "CURRENT_TIMESTAMP" }), async (world) => {
    assert.equal(await world.erase(), 200);
    const row = world.row("m");
    assert.deepEqual([row.status, row.provider_message_id, Boolean(row.sent_at), row.subject, row.user_id], ["sent", "p1", true, "", null]);
  });
  await check("a status that changes before commit refuses", mail("m"), async (world) => {
    const after = beforeCommit(world, "UPDATE notification_email_queue SET status = 'sent' WHERE id = 'm'");
    assert.equal(await world.erase(), 409);
    assert.equal(snapshot(world.db), after());
  });

  // The worker, both orders, without any transport.
  await check("claim first, then deletion: refused", mail("m", { status: "'failed'" }), async (world) => {
    assert.equal((await loadDueEmails(world.D, 1)).length, 1);
    await refused(world);
  });
  for (const [name, change, expectDeleted] of [
    ["deletion between the worker's read and claim leaves nothing to send", null, true],
    ["a new body between read and claim is not claimed with the old one", "UPDATE notification_email_queue SET body_text = 'newer' WHERE id = 'm'", false],
    ["a new recipient between read and claim is not claimed", "UPDATE notification_email_queue SET to_email = 'two@example.invalid' WHERE id = 'm'", false],
    ["a new attempt count between read and claim is not claimed", "UPDATE notification_email_queue SET attempt_count = 3 WHERE id = 'm'", false],
  ] as const) {
    await check(name, mail("m"), async (world) => {
      const between = async () => {
        if (change) world.db.exec(change);
        else assert.equal(await world.erase(), 200);
      };
      const reading = {
        prepare(sql: string) {
          const statement = world.D.prepare(sql);
          if (/^\s*SELECT id, /.test(sql) && sql.includes("notification_email_queue")) {
            const all = statement.all;
            statement.all = async () => { const found = await all(); await between(); return found; };
          }
          return statement;
        },
      };
      assert.equal((await loadDueEmails(reading, 5)).length, 0);
      if (expectDeleted) assert.equal(world.row("m").locked_at, null);
    });
  }

  await liveClaims();

  // Admin actions and the audit copies they make.
  await check("retrying a cleared row is refused", mail("m"), async (world) => {
    assert.equal(await world.erase(), 200);
    const before = snapshot(world.db);
    const response = await handleManageNotificationEmail(world.D, admin, { email_id: "m", email_action: "retry" });
    assert.equal(response.status, 409);
    assert.equal(snapshot(world.db), before);
    assert.equal((await loadDueEmails(world.D, 1)).length, 0);
  });
  await check("an admin action whose recipient changed is refused", mail("m"), async (world) => {
    const after = beforeCommit(world, "UPDATE notification_email_queue SET to_email = 'two@example.invalid' WHERE id = 'm'");
    const response = await handleManageNotificationEmail(world.D, admin, { email_id: "m", email_action: "cancel" });
    assert.equal(response.status, 409);
    assert.equal(snapshot(world.db), after());
  });
  const OLD_AUDIT = `INSERT INTO audit_events(id,actor_user_id,action,entity_type,entity_id,metadata) VALUES
    ('old','w','premium.email.cancel','notification_email_queue','m','{"to_email":"${ADDRESS}"}'),
    ('same','w','franchise.note','franchises','m','{"keep":true}');`;
  await check("audit copies of the mail are cleared, others kept", mail("m") + OLD_AUDIT, async (world) => {
    for (const action of ["cancel", "retry", "cancel"]) {
      assert.equal((await handleManageNotificationEmail(world.D, admin, { email_id: "m", email_action: action })).status, 200);
    }
    assert.equal(world.n("audit_events WHERE id <> 'old' AND metadata LIKE ?", `%${ADDRESS}%`), 0, "a new audit row carries the recipient");
    const dated = world.db.prepare("SELECT id,action,entity_type,entity_id,created_at,actor_user_id FROM audit_events ORDER BY id").all();
    assert.equal(await world.erase(), 200);
    assert.equal(world.n("audit_events WHERE entity_type = 'notification_email_queue' AND metadata IS NOT NULL"), 0);
    assert.equal(world.n("audit_events WHERE id = 'same' AND metadata = '{\"keep\":true}'"), 1);
    const kept = new Map(world.db.prepare("SELECT id,action,entity_type,entity_id,created_at,actor_user_id FROM audit_events").all().map((row: any) => [row.id, row]));
    for (const row of dated as any[]) assert.deepEqual(kept.get(row.id), row);
  });
  await check("a skipped audit scrub rolls the deletion back", mail("m") + OLD_AUDIT, async (world) => {
    const before = snapshot(world.db);
    const prepare = world.D.prepare;
    world.D.prepare = (sql: string) =>
      prepare(sql.startsWith("UPDATE audit_events SET metadata = NULL") ? sql.replace("WHERE id IN", "WHERE id <> 'old' AND id IN") : sql);
    assert.notEqual(await world.erase(), 200);
    assert.equal(snapshot(world.db), before);
  });

  // Writers that run after the decision they report.
  const everyWriter = async (world: World, userId: string | null, to: string) => [
    await notes.queueNotificationEmail(world.D, { user_id: userId, to_email: to, subject: "s", body_text: "b" }),
    await notes.createPremiumNotification(world.D, { user_id: userId, notification_type: "payment_approved", title: "t", message: "m" }),
    await notes.recordPremiumEvent(world.D, { user_id: userId, event_type: "premium_page_view" }),
    (await recordProductEvent(world.D, { franchise_id: "zed", event_type: "listing_view" }, { userId })).ok,
  ];
  await check("every writer writes once for an active account", "", async (world) => {
    const out = await everyWriter(world, "u", ` ${ADDRESS.toUpperCase()} `);
    assert.ok(out.every(Boolean), JSON.stringify(out));
    assert.equal(personal(world), 4);
  });
  await check("no writer writes for a deleted account or its former address", "", async (world) => {
    assert.equal(await world.erase(), 200);
    const before = snapshot(world.db);
    assert.deepEqual(await everyWriter(world, "u", ADDRESS), [null, null, null, false]);
    assert.equal(snapshot(world.db), before);
  });
  await check("mail to an address that is no longer the account's is not queued", "", async (world) => {
    assert.equal(await notes.queueNotificationEmail(world.D, { user_id: "u", to_email: "old@example.invalid" }), null);
    assert.equal(world.n("notification_email_queue"), 0);
  });
  await check("anonymous events are still recorded", "", async (world) => {
    assert.ok(await notes.recordPremiumEvent(world.D, { event_type: "premium_page_view" }));
    assert.equal((await recordProductEvent(world.D, { franchise_id: "zed", event_type: "listing_view" })).ok, true);
  });

  // Approval does not record a membership event, and deletion refuses a paid account without one; the event a paid
  // account needs is seeded so that these cases reach the writers.
  const PAID = "INSERT INTO user_membership_events(id,user_id,status,reason,effective_at,recorded_at) VALUES('me','u','premium','test',CURRENT_TIMESTAMP,CURRENT_TIMESTAMP);";
  const submit = async (world: World) => {
    assert.equal((await confirmPremiumPayment(world.D, testActor(), { order_id: "one", submitted_amount: 3000001, payer_name: "sample" })).status, 200);
    return world.db.prepare("SELECT id FROM premium_payment_confirmations").get()!.id as string;
  };
  await check("a confirmation's follow-ups are written once, and deletion waits for the review", ORDER, async (world) => {
    await submit(world);
    assert.equal(world.n("notification_email_queue WHERE user_id = 'u'"), 1);
    assert.equal(world.n("premium_notifications WHERE user_id = 'u'"), 1);
    await refused(world);
  });
  for (const decision of ["approve", "reject"]) {
    await check(`${decision}: deletion between the decision and its follow-ups leaves nothing personal`, ORDER + (decision === "approve" ? PAID : ""), async (world) => {
      const id = await submit(world);
      const batch = world.D.batch;
      let deleted = 0;
      world.D.batch = async (items: any[]) => {
        const result = await batch(items);
        world.D.batch = batch;
        deleted = await world.erase();
        return result;
      };
      const response = await handleReviewPremiumPayment(world.D, admin, { confirmation_id: id, decision, notes: "reviewed" });
      assert.deepEqual([response.status, deleted], [200, 200]);
      assert.equal(personal(world), 0);
    });
    await check(`${decision}: follow-ups are written once, then cleared by deletion`, ORDER + (decision === "approve" ? PAID : ""), async (world) => {
      const id = await submit(world);
      const count = () => world.n("notification_email_queue WHERE user_id = 'u'");
      const alerts = () => world.n("premium_notifications WHERE user_id = 'u'");
      const [mails, notices] = [count(), alerts()];
      assert.equal((await handleReviewPremiumPayment(world.D, admin, { confirmation_id: id, decision, notes: "reviewed" })).status, 200);
      assert.equal(count() - mails, 1);
      assert.equal(alerts() - notices, decision === "approve" ? 2 : 1);
      assert.equal(await world.erase(), 200);
      assert.equal(personal(world), 0);
    });
  }

  const SUBSCRIPTION = (ends: string) => `INSERT INTO franchise_subscriptions(id,user_id,franchise_id,plan_code,status,starts_at,ends_at)
    VALUES ('s','u','a','p1','active',datetime('now','-1 year'),datetime('now','${ends}'));`;
  for (const [name, ends, run, table] of [
    ["renewal reminder", "+1 day", "queuePremiumRenewalReminders", "premium_subscription_reminders"],
    ["annual report", "-1 day", "queuePremiumAnnualReports", "premium_annual_reports"],
    ["grace notice", "-1 day", "queuePremiumGraceEmails", "premium_grace_notifications"],
  ] as const) {
    const args = run === "queuePremiumGraceEmails" ? [{ grace_period_days: 7 }] : [];
    await check(`${name}: written once for an active account`, SUBSCRIPTION(ends), async (world) => {
      assert.equal(await lifecycle[run](world.D, ...args), 1);
      assert.equal(world.n(`${table} WHERE user_id = 'u'`), 1);
      assert.equal(world.n("notification_email_queue WHERE user_id = 'u'"), 1);
    });
    await check(`${name}: deletion between the mail and its record leaves nothing personal`, SUBSCRIPTION(ends), async (world) => {
      let done = false;
      const after = {
        ...world.D,
        prepare(sql: string) {
          const statement = world.D.prepare(sql);
          if (sql.includes("INSERT INTO notification_email_queue")) {
            const run = statement.run;
            statement.run = async () => {
              const result = await run();
              if (!done) {
                done = true;
                // The deletion's effect on the account and on the rows it owns, at this exact moment.
                world.db.exec(`UPDATE users SET status='deleted', primary_email='deleted+u@deleted.invalid' WHERE id='u';
                  UPDATE notification_email_queue SET user_id=NULL, to_email='deleted+u@deleted.invalid', status='cancelled' WHERE user_id='u';`);
              }
              return result;
            };
          }
          return statement;
        },
      };
      await lifecycle[run](after, ...args);
      assert.ok(done);
      assert.equal(personal(world), 0);
    });
    await check(`${name}: nothing for an account already deleted`, SUBSCRIPTION(ends) + "UPDATE users SET status='deleted' WHERE id='u';", async (world) => {
      await lifecycle[run](world.D, ...args);
      assert.equal(personal(world), 0);
    });
  }

  // Pending work that changes without its timestamp changing.
  const EDIT = "INSERT INTO listing_edit_suggestions(id,franchise_id,suggested_by_user_id,field_name,suggested_value) VALUES('e','zed','u','json_diff','{}');";
  const CLAIM = "INSERT INTO franchise_claims(id,franchise_id,claimant_user_id,status,evidence_text) VALUES('cp','yyy','u','pending','first');";
  const ATTEMPT = CLAIM +
    `INSERT INTO franchisor_submission_attempts(id,user_id,franchise_id,claim_id,kind,status,fingerprint,payload_json) VALUES('t','u','yyy','cp','claim','pending','${"a".repeat(64)}','{}');`;
  const changes: [string, string, string][] = [
    ["a proposed value", EDIT, "UPDATE listing_edit_suggestions SET suggested_value='changed' WHERE id='e'"],
    ["an old value", EDIT, "UPDATE listing_edit_suggestions SET old_value='changed' WHERE id='e'"],
    ["claim evidence", CLAIM, "UPDATE franchise_claims SET evidence_text='second' WHERE id='cp'"],
    ["a claim decision field", CLAIM, "UPDATE franchise_claims SET review_notes='seen' WHERE id='cp'"],
    ["an attempt fingerprint", ATTEMPT, `UPDATE franchisor_submission_attempts SET fingerprint='${"b".repeat(64)}' WHERE id='t'`],
    ["an attempt payload", ATTEMPT, "UPDATE franchisor_submission_attempts SET payload_json='{\"a\":1}' WHERE id='t'"],
  ];
  for (const [name, seed, change] of changes) {
    await check(`changed ${name} under the same timestamp refuses`, seed, async (world) => {
      let after = "";
      world.D.hooks.beforePrepare = (sql: string) => {
        if (after || !sql.startsWith("SELECT id, status, primary_email FROM users")) return;
        world.db.exec(change);
        after = snapshot(world.db);
      };
      assert.equal(await world.erase(), 409);
      assert.ok(after, "the change never happened");
      assert.equal(snapshot(world.db), after);
    });
  }
  await check("unchanged pending claim and edit are cancelled", EDIT + ATTEMPT, async (world) => {
    assert.equal(await world.erase(), 200);
    assert.equal(world.n("listing_edit_suggestions WHERE status='cancelled'"), 1);
    assert.equal(world.n("franchise_claims WHERE status='cancelled'"), 1);
    assert.equal(world.n("franchisor_submission_attempts WHERE status='cancelled'"), 1);
  });
  for (const [name, rows] of [["a truncated", [{ kind: "edit" }]], ["a short", [{ kind: "edit", r: "[\"e\"]" }]], ["an unknown kind of", [{ kind: "note", r: "[]" }]]] as const) {
    await check(`${name} pending row answers 503 before any write`, EDIT, async (world) => {
      const prepare = world.D.prepare;
      world.D.prepare = (sql: string) => {
        const statement = prepare(sql);
        if (sql.includes("AS kind")) statement.all = async () => ({ success: true, results: rows });
        return statement;
      };
      await refused(world, 503);
    });
  }
  tally.done();
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
