import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
// @ts-ignore Pages Functions are JavaScript modules without generated declarations.
import { assertActiveD1User, authErrorResponse, markD1UserDeleted, upsertD1User } from "../functions/_clerk-auth.js";
import { createTestDb, makeD1, seedUser } from "./db-fixtures";

async function checkAuthStatus() {
  // A real database from the migrations, so the identity lookups behave as they do live.
  const raw = createTestDb();
  const db = makeD1(raw) as any;
  const clerkUser = (id: string, email = `${id}@example.invalid`) => ({ id, emailAddresses: [{ id: "email1", emailAddress: email, verification: { status: "verified" } }], primaryEmailAddressId: "email1" });
  const refused = async (user: any) => assert.rejects(async () => assertActiveD1User(user), (error: any) => error.code === "ACCOUNT_INACTIVE");
  const setStatus = (id: string, status: string) => raw.prepare("UPDATE users SET status = ? WHERE id = ?").run(status, id);

  const created = await upsertD1User(db, clerkUser("new-user"));
  assert.equal(created.status, "active", "new Clerk users start active");
  assertActiveD1User(created);

  // Signed in before, then suspended.
  setStatus(created.id, "suspended");
  const suspended = await upsertD1User(db, clerkUser("new-user"));
  assert.equal(suspended.status, "suspended", "Clerk sync must preserve suspended status");
  await refused(suspended);

  // Suspended, and the sign-in link was revoked.
  raw.prepare("UPDATE user_identities SET revoked_at = CURRENT_TIMESTAMP WHERE clerk_user_id = 'new-user'").run();
  const relinked = await upsertD1User(db, clerkUser("new-user"));
  assert.equal(relinked.id, created.id);
  assert.equal(relinked.status, "suspended", "a revoked link must not revive a suspended account");

  // A suspended row from before sign-in links existed, found by its email.
  seedUser(raw, "old-row", [], "suspended");
  const old = await upsertD1User(db, clerkUser("another-clerk-id", "old-row@example.invalid"));
  assert.equal(old.id, "old-row");
  assert.equal(old.status, "suspended", "an email match must preserve suspended status");
  await refused(old);

  const removed = await upsertD1User(db, clerkUser("deleted-user"));
  await markD1UserDeleted(db, "deleted-user");
  const deleted = await upsertD1User(db, clerkUser("deleted-user"));
  assert.equal(deleted.id, removed.id);
  assert.equal(deleted.status, "deleted", "later Clerk updates must not revive deleted users");
  await refused(deleted);
  console.log("Auth status checks passed: new users are active, suspensions and deletions remain inactive.");
}

async function main() {
  await checkAuthStatus();
  const unavailable = authErrorResponse(new Error("D1_ERROR: Your account has exceeded daily row read limit"));
  assert.ok(unavailable);
  assert.equal(unavailable.status, 503);
  const body = await unavailable.json();
  assert.equal(body.error, "ACCOUNT_DATA_UNAVAILABLE");
  assert.ok(!JSON.stringify(body).includes("D1_ERROR"));
  assert.equal(authErrorResponse(new Error("unrelated")), null);
  const store = new Map();
  const clerk = { session: { id: "session1", getToken: async () => "test-token" }, user: { fullName: "Test", primaryEmailAddress: {emailAddress:"test@example.invalid"} }, load: async () => {} };
  let mode = "outage";
  const context: any = { URL, URLSearchParams, console, Set, Date, Error, TypeError,
    sessionStorage: { getItem: (k: string) => store.get(k), setItem: (k: string,v: string) => store.set(k,v), removeItem: (k: string) => store.delete(k) },
    document: {querySelectorAll: () => [], title: "Test"},
    fetch: async (url: string) => {
      if(url === "/auth-config") return {ok:true, status:200, json:async()=>({configured:true, publishableKey:"offline-test-setting"})};
      if(mode === "network") throw new TypeError("Failed to fetch");
      return { ok: mode === "ok", status: mode === "ok" ? 200 : mode === "forbidden" ? 403 : 503,
        json: async()=> mode === "ok" ? {success:true,user:{roles:["staff"]}} : {success:false,error:mode === "forbidden" ? "ROLE_FORBIDDEN" : "ACCOUNT_DATA_UNAVAILABLE",message:"Unavailable"} };
    }
  };
  context.window = {Clerk:clerk, location:{href:"https://example.invalid/login/",origin:"https://example.invalid",pathname:"/login/",search:"",hash:""},
    FranchiseFetch:{readJson:(r: any)=>r.json()},
    FranchiseAuthDebug:{create:()=>new Proxy({}, {get:(_,k)=> k === "initEvents" ? ()=>[] : ()=>""})} };
  vm.runInNewContext(readFileSync("js/auth-clerk-core.js","utf8"),context);
  const auth: any = {}; const core=context.window.FranchiseAuthCore.create(auth);
  const fallback=await core.syncSessionUser("franchisee");
  assert.equal(fallback.sync_pending,true);assert.equal(fallback.roles.length,0);
  assert.equal(store.get("franchise_auth_pending_role"),"franchisee");
  await assert.rejects(core.syncUser()); // protected consumers remain strict
  mode="forbidden";await assert.rejects(core.syncSessionUser());
  mode="network";assert.equal((await core.syncSessionUser()).sync_pending,true);
  mode="ok";assert.equal((await core.syncSessionUser()).roles[0],"staff");
  assert.equal(store.has("franchise_auth_pending_role"),false);
  console.log("Outage checks passed: Clerk session preserved, no fallback roles, strict sync fails, pending registration recovers.");
}
main().catch(e=>{console.error(e);process.exitCode=1;});
