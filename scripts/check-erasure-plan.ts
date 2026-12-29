// B03: account erasure must commit exactly the records it planned against, leave no private copy behind,
// and report local erasure, pending media and pending pages separately. Offline, in-memory, test data only.
import { counter, d1, deletionPayload, makeDb, snapshot, testActor } from "./_review-fixture";

const { deleteAccount } = require("../functions/_profile-account.js");
const { handleReviewEditSuggestion } = require("../functions/_dashboard-actions.js");
const { handleFranchiseeSubmit } = require("../functions/_form-submit-franchisee.js");
const { queueOwnerReview } = require("../functions/_profile-owner-review.js");
const { updateFranchisorProfile, updateOwnedListing } = require("../functions/_profile-franchisor-actions.js");
const { updateFranchiseeProfile } = require("../functions/_profile-franchisee-actions.js");
const { proposalKnowledgeStatements } = require("../functions/_proposal-knowledge.js");

const { check, done } = counter();
const SALT = "dummy-block-salt";

function seed() {
  const db = makeDb();
  db.exec(`
    INSERT INTO network_sites(id,domain,name,site_type) VALUES ('s','other.invalid','other','franchisor');
    INSERT INTO users(id,clerk_user_id,primary_email) VALUES ('u','u1','one@example.invalid'),('w','w1','other@example.invalid');
    INSERT INTO ocr_provider_configs(provider_key,display_name) VALUES ('test','test');
  `);
  return db;
}

/** A proven, published brand owned by u with one exclusive document and its extracted text. */
function ownedBrand(db: any) {
  db.exec(`
    INSERT INTO franchises(id,brand_name,slug,source_site_id,status,source_sheet,owner_user_id,raw_payload,phone)
      VALUES ('a','Alpha','alpha','site_franchisee_id','free','FRANCHISOR','u','{"note":"private-raw"}','private-phone');
    INSERT INTO franchise_site_publications(id,franchise_id,site_id,slug,publication_status)
      VALUES ('pa','a','site_franchisee_id','alpha','published');
    INSERT INTO franchise_claims(id,franchise_id,claimant_user_id,status,evidence_text) VALUES ('ca','a','u','approved','private-proof');
  `);
}

function ownedDocument(db: any) {
  db.exec(`
    INSERT INTO franchise_assets(id,franchise_id,asset_type,r2_bucket,r2_key) VALUES ('solo','a','proposal','FRANCHISE_ASSETS','unique/doc.pdf');
    INSERT INTO franchise_asset_knowledge(id,asset_id,franchise_id,extraction_method,source_text,source_text_r2_bucket,source_text_r2_key)
      VALUES ('k','solo','a','ocr','private-knowledge','FRANCHISE_ASSETS','unique/doc.txt');
  `);
}

const rows = (db: any, sql: string) => db.prepare(sql).all();
const count = (db: any, from: string) => (db.prepare(`SELECT count(*) n FROM ${from}`).get() as any).n;
const value = (db: any, sql: string) => Object.values(db.prepare(sql).get() || {})[0];

async function erase(db: any, hooks: any = {}, actor: any = testActor()) {
  const D = d1(db, hooks);
  let status = 0;
  let body: any = {};
  try {
    const res = await deleteAccount({ franchise_db: D, USER_BLOCK_SALT: SALT }, D, actor, deletionPayload());
    status = res.status;
    body = await res.json();
  } catch (error: any) {
    body = { thrown: String(error?.message || error).slice(0, 120) };
    status = 500;
  }
  return { status, body, D };
}

/** Run one competing statement right before the batch and require that nothing but it changed. */
async function competing(name: string, setup: (db: any) => void, sql: string) {
  const db = seed();
  setup(db);
  let expected = "";
  const hooks: any = {
    beforeBatch() {
      hooks.beforeBatch = undefined;
      db.prepare(sql).run();
      expected = snapshot(db);
    },
  };
  const out = await erase(db, hooks);
  check(`competing ${name}: hook fired`, expected !== "", JSON.stringify(out.body).slice(0, 160));
  check(`competing ${name}: refused with 409 and only that change`, out.status === 409 && snapshot(db) === expected, `status=${out.status}`);
  db.close();
}

async function main() {
  const brand = (db: any) => {
    ownedBrand(db);
    ownedDocument(db);
  };
  await competing("removed claim", brand, "DELETE FROM franchise_claims WHERE id='ca'");
  await competing("new asset", brand, "INSERT INTO franchise_assets(id,franchise_id,asset_type,r2_bucket,r2_key) VALUES ('late','a','proposal','FRANCHISE_ASSETS','late/doc.pdf')");
  await competing("sibling publication", brand, "INSERT INTO franchise_site_publications(id,franchise_id,site_id,slug,publication_status) VALUES ('ps','a','s','alpha','published')");
  await competing("new lead", brand, "INSERT INTO franchise_leads(id,franchisee_user_id,message) VALUES ('late','u','private-late')");
  await competing("new reference to the document", brand, "INSERT INTO ocr_content_cache(content_hash,text,provider_key,text_r2_bucket,text_r2_key) VALUES ('z','','test','FRANCHISE_ASSETS','unique/doc.txt')");

  // Uncovered sibling identity: the block could not name every way back in.
  {
    const db = seed();
    db.exec("INSERT INTO user_identities(id,user_id,app_key,clerk_user_id,email_at_link,link_basis,verified_email) VALUES ('l','u','other','u2','second@example.invalid','verified_email',1)");
    const before = snapshot(db);
    const out = await erase(db);
    check("uncovered identity: 409, nothing written", out.status === 409 && snapshot(db) === before, `status=${out.status}`);
    db.close();
  }
  // A block hash that belongs to someone else.
  {
    const db = seed();
    const { hashBlockedEmail } = require("../functions/_clerk-auth.js");
    const hash = await hashBlockedEmail("one@example.invalid", SALT);
    db.prepare("INSERT INTO user_blocks(id,user_id,email_hash,acknowledged_at,acknowledgement_version) VALUES ('b','w',?,CURRENT_TIMESTAMP,'x')").run(hash);
    const before = snapshot(db);
    const out = await erase(db);
    check("block owned by another person: 409, nothing written", out.status === 409 && snapshot(db) === before, `status=${out.status}`);
    db.close();
  }

  // Declaration only is proof of ownership.
  {
    const db = seed();
    db.exec(`
      INSERT INTO franchises(id,brand_name,slug,source_site_id,status,source_sheet,owner_user_id) VALUES ('a','Alpha','alpha','site_franchisee_id','free','FRANCHISOR','u');
      INSERT INTO franchise_site_publications(id,franchise_id,site_id,slug,publication_status) VALUES ('pa','a','site_franchisee_id','alpha','published');
      INSERT INTO franchisor_submission_attempts(id,user_id,franchise_id,kind,payload_json,fingerprint,status,pic_name)
        VALUES ('at','u','a','brand','{"pic":"private-pic"}',hex(zeroblob(32)),'approved','private-pic');
      INSERT INTO listing_declarations(attempt_id,franchise_id,site_id,user_id,authority,truth,wording_version,stpw_number)
        VALUES ('at','a','site_franchisee_id','u',1,1,'v1','private-stpw');
    `);
    const out = await erase(db);
    check("declaration only: erased and archived", out.status === 200 && value(db, "SELECT status FROM franchises WHERE id='a'") === "archived", JSON.stringify(out.body).slice(0, 160));
    check("declaration only: keys kept, personal values gone",
      count(db, "listing_declarations WHERE attempt_id='at' AND user_id='u' AND stpw_number IS NULL") === 1 &&
      count(db, "franchisor_submission_attempts WHERE payload_json='{}' AND pic_name IS NULL AND length(fingerprint)=64 AND fingerprint<>hex(zeroblob(32))") === 1);
    db.close();
  }

  // Rejected draft only.
  {
    const db = seed();
    db.exec(`
      INSERT INTO franchises(id,brand_name,slug,source_site_id,status,source_sheet,raw_payload) VALUES ('d','Delta','delta','site_franchisee_id','pending_review','FRANCHISOR','{"n":"private-draft"}');
      INSERT INTO franchise_submission_reviews(id,franchise_id,applicant_user_id) VALUES ('rd','d','u');
      UPDATE franchise_submission_reviews SET status='rejected',review_notes='private-note',reviewed_by_user_id='w' WHERE id='rd';
      INSERT INTO legacy_source_rows(id,source_sheet,normalized_key,target_table,target_id,raw_payload) VALUES ('lg','FRANCHISOR','private-key','franchises','d','{"n":"private"}');
      INSERT INTO franchises(id,brand_name,slug,source_site_id,status,source_sheet,raw_payload) VALUES ('x','Other','other','s','unclaimed','UNCLAIMED','{"n":"public"}');
      INSERT INTO legacy_source_rows(id,source_sheet,normalized_key,target_table,target_id,raw_payload) VALUES ('keep','UNCLAIMED','other','franchises','x','{"n":"public"}');
    `);
    const out = await erase(db);
    check("rejected draft: scrubbed, not archived", out.status === 200 && count(db, "franchises WHERE id='d' AND status='pending_review' AND raw_payload IS NULL") === 1, JSON.stringify(out.body).slice(0, 160));
    check("rejected draft: own legacy row and review note gone, others kept",
      count(db, "legacy_source_rows WHERE id='lg'") === 0 && count(db, "legacy_source_rows WHERE id='keep'") === 1 &&
      count(db, "franchise_submission_reviews WHERE review_notes<>''") === 0 && count(db, "franchises WHERE id='x' AND raw_payload IS NOT NULL") === 1);
    check("no pages: reported as none", out.body.pages === "none" && out.body.media === "none", `pages=${out.body.pages} media=${out.body.media}`);
    db.close();
  }

  // A pending claim with its matching attempt, and a pending edit, are cancelled together with the erasure.
  {
    const db = seed();
    db.exec(`
      INSERT INTO franchises(id,brand_name,slug,source_site_id,status,source_sheet) VALUES ('c','Gamma','gamma','s','unclaimed','UNCLAIMED'),('p','Public','public','site_franchisee_id','free','FRANCHISOR');
      INSERT INTO franchise_claims(id,franchise_id,claimant_user_id,status,evidence_text) VALUES ('cc','c','u','pending','private-proof');
      INSERT INTO franchisor_submission_attempts(id,user_id,franchise_id,claim_id,kind,payload_json,fingerprint,evidence_text)
        VALUES ('at','u','c','cc','claim','{"e":"private"}',hex(zeroblob(32)),'private-evidence');
      INSERT INTO listing_edit_suggestions(id,franchise_id,site_id,suggested_by_user_id,field_name,old_value,suggested_value,reason)
        VALUES ('e','p','site_franchisee_id','u','json_diff','{"phone":"private-old"}','{"phone":"private-new"}','private-reason');
    `);
    const out = await erase(db);
    check("cancellable claim and edit: erased", out.status === 200, JSON.stringify(out.body).slice(0, 160));
    check("cancellable claim and edit: cancelled and scrubbed",
      count(db, "franchise_claims WHERE id='cc' AND status='cancelled' AND evidence_text IS NULL") === 1 &&
      count(db, "franchisor_submission_attempts WHERE id='at' AND status='cancelled' AND evidence_text IS NULL AND payload_json='{}'") === 1 &&
      count(db, "listing_edit_suggestions WHERE id='e' AND status='cancelled' AND old_value IS NULL AND suggested_value IS NULL AND reason IS NULL") === 1);
    db.close();
  }

  // A pending claim attempt that matches no pending claim is unresolved: nothing changes.
  {
    const db = seed();
    db.exec(`INSERT INTO franchisor_submission_attempts(id,user_id,kind,payload_json,fingerprint) VALUES ('at','u','claim','{}',hex(zeroblob(32)))`);
    const before = snapshot(db);
    const out = await erase(db);
    check("unmatched attempt: 409, nothing written", out.status === 409 && snapshot(db) === before, `status=${out.status}`);
    db.close();
  }

  // A profile another owner's listing depends on, and an unconfirmed payment, both defer.
  {
    const db = seed();
    db.exec(`
      INSERT INTO franchisor_profiles(id,user_id,company_name) VALUES ('fp','u','private-co');
      INSERT INTO franchises(id,brand_name,slug,source_site_id,status,source_sheet,owner_user_id,franchisor_profile_id) VALUES ('y','Shared','shared','s','free','FRANCHISOR','w','fp');
    `);
    const before = snapshot(db);
    const out = await erase(db);
    check("shared profile: 409, nothing written", out.status === 409 && snapshot(db) === before, `status=${out.status}`);
    db.close();
  }
  {
    const db = seed();
    ownedBrand(db);
    db.exec(`
      INSERT INTO premium_orders(id,user_id,franchise_id,unique_code,payable_amount,expires_at,status) VALUES ('o','u','a',1,3000001,datetime('now','+1 day'),'confirmation_submitted');
      INSERT INTO premium_payment_confirmations(id,order_id,user_id,franchise_id,payer_name,submitted_amount) VALUES ('pc','o','u','a','private-payer',3000001);
    `);
    const before = snapshot(db);
    const out = await erase(db);
    check("unreviewed payment: 409, nothing written", out.status === 409 && snapshot(db) === before, `status=${out.status}`);
    db.exec("UPDATE premium_payment_confirmations SET review_status='approved'; UPDATE premium_orders SET status='paid'");
    const settled = await erase(db);
    check("settled payment: erased, amounts and link kept, payer cleared",
      settled.status === 200 && count(db, "premium_payment_confirmations WHERE payer_name IS NULL AND submitted_amount=3000001 AND order_id='o'") === 1,
      JSON.stringify(settled.body).slice(0, 160));
    db.close();
  }

  // Full case: preserved evidence, shared objects, no private copy left, exact rows, separate statuses.
  {
    const db = seed();
    brand(db);
    db.exec(`
      INSERT INTO franchises(id,brand_name,slug,source_site_id,status,source_sheet,owner_user_id) VALUES ('other','Kept','kept','s','free','FRANCHISOR','w');
      INSERT INTO franchise_assets(id,franchise_id,asset_type,r2_bucket,r2_key) VALUES ('mine','a','logo','FRANCHISE_ASSETS','shared/logo.png'),('theirs','other','logo','franchise-assets','shared/logo.png');
      INSERT INTO franchise_assets(id,franchise_id,asset_type,r2_bucket,r2_key,status) VALUES ('hold','a','document','FRANCHISE_ASSETS_PRIVATE','premium-receipts/x.pdf','pending_review');
      INSERT INTO listing_contacts(franchise_id,owner_user_id,email_contact) VALUES ('a','u','one@example.invalid');
      INSERT INTO franchise_contacts(id,franchise_id,source_site_id,contact_type,value,normalized_value) VALUES ('fc','a','site_franchisee_id','email','private-contact','private-contact');
      INSERT INTO franchise_leads(id,franchise_id,franchisee_user_id,name,message) VALUES ('mine','other','u','private-name','private-msg');
      INSERT INTO franchise_leads(id,franchise_id,franchisee_user_id,name,message) VALUES ('theirs','a','w','Third Party','third-party-msg');
      INSERT INTO audit_events(id,actor_user_id,action,entity_type,entity_id,metadata) VALUES ('au','u','x','franchises','a','{"m":"private-audit"}');
      INSERT INTO notification_email_queue(id,user_id,to_email,subject,body_text,category) VALUES ('q','u','one@example.invalid','private-subject','private-body','x');
      INSERT INTO email_role_grants(id,email,email_normalized,role,scope_type,scope_id,note) VALUES ('g','one@example.invalid','one@example.invalid','staff','site','site_franchisee_id','private-grant');
      INSERT INTO franchisee_profiles(id,user_id,name) VALUES ('pf','u','private-profile');
    `);
    const out = await erase(db);
    check("full case: erased", out.status === 200, JSON.stringify(out.body).slice(0, 200));
    const leftovers = snapshot(db).match(/private-(raw|phone|proof|knowledge|contact|name|msg|audit|subject|body|grant|profile)/g) || [];
    check("full case: no private marker remains", leftovers.length === 0, [...new Set(leftovers)].join(","));
    check("full case: third party rows unchanged",
      count(db, "franchise_leads WHERE id='theirs' AND message='third-party-msg' AND name='Third Party'") === 1 &&
      count(db, "franchise_assets WHERE id='theirs' AND r2_key='shared/logo.png' AND status='active'") === 1);
    check("full case: shared and reserved objects kept",
      count(db, "franchise_assets WHERE id='mine' AND r2_key='shared/logo.png'") === 1 &&
      count(db, "franchise_assets WHERE id='hold' AND r2_key='premium-receipts/x.pdf' AND status='pending_review'") === 1 &&
      count(db, "asset_cleanup_outbox WHERE r2_key IN ('shared/logo.png','premium-receipts/x.pdf')") === 0);
    check("full case: exclusive document retired and queued once",
      count(db, "franchise_assets WHERE id='solo' AND status='deleted' AND r2_key IS NULL AND r2_bucket IS NULL") === 1 &&
      count(db, "franchise_asset_knowledge WHERE id='k'") === 0 &&
      JSON.stringify(rows(db, "SELECT r2_key FROM asset_cleanup_outbox ORDER BY r2_key").map((r: any) => r.r2_key)) === JSON.stringify(["unique/doc.pdf", "unique/doc.txt"]),
      JSON.stringify(rows(db, "SELECT r2_key FROM asset_cleanup_outbox")));
    check("full case: page hidden and rebuild queued with removal record",
      value(db, "SELECT publication_status FROM franchise_site_publications WHERE id='pa'") === "hidden" &&
      count(db, "site_rebuild_requests WHERE franchise_id='a' AND reason='brand_removed'") === 1 &&
      count(db, "franchise_removals WHERE franchise_id='a' AND previous_publications LIKE '%published%'") === 1);
    check("full case: media and pages reported separately",
      out.body.media === "pending" && out.body.cleanupPending === 2 && out.body.pages === "pending" && out.body.pagesPending === 1,
      `media=${out.body.media} n=${out.body.cleanupPending} pages=${out.body.pages} p=${out.body.pagesPending}`);
    check("full case: no foreign key damage", rows(db, "PRAGMA foreign_key_check").length === 0);

    const after = snapshot(db);
    const again = await erase(db);
    check("repeat: same pending counts from durable rows, no new effects",
      again.status === 200 && again.body.cleanupPending === 2 && again.body.pagesPending === 1 && snapshot(db) === after,
      JSON.stringify(again.body).slice(0, 200));
    db.exec("UPDATE asset_cleanup_outbox SET status='done'; UPDATE site_rebuild_requests SET status='deployed'");
    const finished = await erase(db);
    check("repeat after the jobs finished", finished.body.media === "complete" && finished.body.pages === "complete", `${finished.body.media}/${finished.body.pages}`);
    db.close();
  }

  // Lost response: the batch commits and then the call throws.
  {
    const db = seed();
    brand(db);
    const D: any = d1(db);
    const batch = D.batch.bind(D);
    D.batch = async (items: any[]) => {
      await batch(items);
      throw new Error("lost response");
    };
    const res = await deleteAccount({ franchise_db: D, USER_BLOCK_SALT: SALT }, D, testActor(), deletionPayload());
    const body = await res.json();
    check("lost response: reconciled with pending jobs", res.status === 200 && body.media === "pending" && body.cleanupPending === 2 && body.pages === "pending", JSON.stringify(body).slice(0, 200));
    db.close();
  }

  // Every batch position rolls back completely.
  {
    const db = seed();
    brand(db);
    const before = snapshot(db);
    db.exec("SAVEPOINT measure");
    const first = await erase(db);
    const size = first.D.state.steps;
    db.exec("ROLLBACK TO measure; RELEASE measure");
    let ok = 0;
    for (let index = 0; index < size; index += 1) {
      const out = await erase(db, { failAt: index });
      if (out.body.thrown === "test rollback" && snapshot(db) === before) ok += 1;
    }
    check("rollback at every position", first.status === 200 && size > 0 && ok === size, `${ok}/${size}`);
    db.close();
  }

  // An edit cannot be committed for a proposer who is no longer active.
  {
    const db = seed();
    db.exec(`
      INSERT INTO franchises(id,brand_name,slug,source_site_id,status,source_sheet) VALUES ('p','Public','public','site_franchisee_id','free','FRANCHISOR');
      INSERT INTO franchise_site_publications(id,franchise_id,site_id,slug,publication_status) VALUES ('pp','p','site_franchisee_id','public','published');
      INSERT INTO users(id,clerk_user_id,primary_email) VALUES ('adm','adm1','admin@example.invalid');
      INSERT INTO user_roles(id,user_id,role,scope_type,scope_id) VALUES ('r','adm','admin','network','network');
      INSERT INTO listing_edit_suggestions(id,franchise_id,site_id,suggested_by_user_id,field_name,old_value,suggested_value)
        VALUES ('e','p','site_franchisee_id','u','json_diff','{"short_desc":null}','{"short_desc":"Teks baru untuk uji"}');
      UPDATE users SET status='deleted' WHERE id='u';
    `);
    const admin = { id: "adm", status: "active", roles: [{ role: "admin", scope_type: "network", scope_id: "network" }] };
    const { editReviewVersion } = require("../functions/_review-guards.js");
    const row: any = db.prepare(`SELECT les.*, les.created_at AS suggestion_created_at, les.updated_at AS suggestion_updated_at,
        f.brand_name, f.owner_user_id, f.status AS franchise_status, f.updated_at AS franchise_updated_at, p.publication_status,
        fp.id AS profile_id, fp.updated_at AS profile_updated_at
      FROM listing_edit_suggestions les JOIN franchises f ON f.id = les.franchise_id
      LEFT JOIN franchise_site_publications p ON p.franchise_id = les.franchise_id AND p.site_id = les.site_id
      LEFT JOIN franchisor_profiles fp ON fp.id = f.franchisor_profile_id WHERE les.id = 'e'`).get();
    const res = await handleReviewEditSuggestion(d1(db), admin, { suggestion_id: "e", decision: "approve", expected_version: editReviewVersion(row) });
    check("inactive proposer: edit not applied",
      res.status !== 200 && value(db, "SELECT status FROM listing_edit_suggestions WHERE id='e'") === "pending" && value(db, "SELECT short_desc FROM franchises WHERE id='p'") === null,
      `status=${res.status}`);
    db.close();
  }

  // Over a limit: the plan defers and writes nothing, instead of erasing a truncated set.
  {
    const db = seed();
    ownedBrand(db);
    const insert = db.prepare("INSERT INTO franchise_assets(id,franchise_id,asset_type,r2_bucket,r2_key) VALUES (?,'a','proposal','FRANCHISE_ASSETS',?)");
    for (let index = 0; index < 501; index += 1) insert.run(`many${index}`, `many/${index}.pdf`);
    const before = snapshot(db);
    const res = await deleteAccount({ USER_BLOCK_SALT: "dummy-salt" }, d1(db), testActor(), deletionPayload());
    const body = await res.json();
    check("over the asset limit: 409, nothing written", res.status === 409 && body.error === "ERASURE_DEFERRED" && snapshot(db) === before, `status=${res.status} ${body.error}`);
    db.close();
  }

  // Writers: nothing is stored for an account that is no longer active.
  {
    const db = seed();
    ownedBrand(db);
    db.exec("UPDATE users SET status='deleted' WHERE id='u'");
    const before = snapshot(db);
    const attempt = async (write: () => Promise<unknown>) => write().then(() => "stored", (error) => `refused ${String(error).slice(0, 80)}`);
    const franchisee = await attempt(() => handleFranchiseeSubmit(d1(db), { name: "Test User", email: "new@example.invalid", whatsapp: "081200000002" }, { id: "u" }));
    check("inactive actor: franchisee application refused", /review_commit_guards|CHECK/.test(franchisee) && snapshot(db) === before, franchisee);
    const review = await attempt(() => queueOwnerReview(d1(db), { id: "u" }, "a", { phone: "081200000003" }, { phone: null }, "json_diff"));
    check("inactive actor: owner change request refused", /review_commit_guards|CHECK/.test(review) && snapshot(db) === before, review);
    db.close();
  }

  // Writers: owner and buyer profile writes, and an owner edit after the listing changed hands.
  {
    const db = seed();
    ownedBrand(db);
    db.exec(`
      INSERT INTO franchisor_profiles(id,user_id,company_name,pic_name,email_contact,country_code,whatsapp,haki_status)
        VALUES ('fp','u','PT Uji','PIC','one@example.invalid','+62','6281200000009','none');
      INSERT INTO franchisee_profiles(id,user_id,name) VALUES ('bp','u','Test');
      UPDATE franchise_site_publications SET publication_status='draft' WHERE id='pa';
    `);
    const attempt = async (write: () => Promise<unknown>) => write().then(() => "stored", (error) => `refused ${String(error).slice(0, 80)}`);
    const guarded = (outcome: string) => /review_commit_guards|CHECK/.test(outcome);
    const changedHands = d1(db, { beforeBatch: () => db.exec("UPDATE franchises SET owner_user_id='w', franchisor_profile_id=NULL WHERE id='a'") });
    const edit = await attempt(() => updateOwnedListing(changedHands, { id: "u" }, { franchise_id: "a", short_desc: "Teks uji baru" }));
    check("owner edit after the listing changed hands: refused", guarded(edit) && value(db, "SELECT short_desc FROM franchises WHERE id='a'") === null, edit);
    db.exec("UPDATE users SET status='deleted' WHERE id='u'");
    const before = snapshot(db);
    const owner = await attempt(() => updateFranchisorProfile(d1(db), { id: "u" }, { company_name: "PT Baru", country_code: "+62", whatsapp: "081200000004" }));
    check("inactive actor: franchisor profile update refused", guarded(owner) && snapshot(db) === before, owner);
    const buyer = await attempt(() => updateFranchiseeProfile(d1(db), { id: "u" }, { city_origin: "Kota Uji" }, { loadFranchiseeProfile: async () => null }));
    check("inactive actor: franchisee profile update refused", guarded(buyer) && snapshot(db) === before, buyer);
    db.close();
  }

  // Writers: no extracted text or suggestion is attached to a document that erasure retired.
  {
    const db = seed();
    ownedBrand(db);
    db.exec("INSERT INTO franchise_assets(id,franchise_id,asset_type,r2_bucket,r2_key,status) VALUES ('gone','a','proposal',NULL,NULL,'deleted')");
    const before = snapshot(db);
    const store = d1(db);
    const outcome = await proposalKnowledgeStatements(store, {
      env: {}, assetId: "gone", listing: { id: "a" }, siteId: "site_franchisee_id", actorUserId: "u", revision: "1",
      result: { sourceText: "Teks uji", method: "ocr", status: "extracted", candidates: { outlet_type: "kios" } },
    }).then((statements: any[]) => store.batch(statements)).then(() => "stored", () => "refused");
    check("retired document: no text or suggestion stored", outcome === "refused" && snapshot(db) === before, outcome);
    db.close();
  }

  // Writers: an approved edit cannot point a listing at an object the cleanup queue holds or has removed.
  for (const queued of [true, false]) {
    const db = seed();
    db.exec(`
      INSERT INTO franchises(id,brand_name,slug,source_site_id,status,source_sheet) VALUES ('p','Public','public','site_franchisee_id','free','FRANCHISOR');
      INSERT INTO franchise_site_publications(id,franchise_id,site_id,slug,publication_status) VALUES ('pp','p','site_franchisee_id','public','published');
      INSERT INTO users(id,clerk_user_id,primary_email) VALUES ('adm','adm1','admin@example.invalid');
      INSERT INTO user_roles(id,user_id,role,scope_type,scope_id) VALUES ('r','adm','admin','network','network');
      INSERT INTO listing_edit_suggestions(id,franchise_id,site_id,suggested_by_user_id,field_name,old_value,suggested_value)
        VALUES ('e','p','site_franchisee_id','u','json_diff','{"logo_url":null}','{"logo_url":"https://static.invalid/queued/logo.png"}');
      ${queued ? "INSERT INTO asset_cleanup_outbox(id,r2_bucket,r2_key,status) VALUES ('q','FRANCHISE_ASSETS','queued/logo.png','done');" : ""}
    `);
    const admin = { id: "adm", status: "active", roles: [{ role: "admin", scope_type: "network", scope_id: "network" }] };
    const res = await handleReviewEditSuggestion(d1(db), admin, { suggestion_id: "e", decision: "approve", expected_version: editVersion(db) });
    const logo = value(db, "SELECT logo_url FROM franchises WHERE id='p'");
    if (queued) check("queued object: approved edit cannot attach it", res.status === 409 && logo === null, `status=${res.status}`);
    else check("control: the same edit applies when the key is not queued", res.status === 200 && Boolean(logo), `status=${res.status}`);
    db.close();
  }

  done();
}

function editVersion(db: any) {
  const { editReviewVersion } = require("../functions/_review-guards.js");
  return editReviewVersion(db.prepare(`SELECT les.*, les.created_at AS suggestion_created_at, les.updated_at AS suggestion_updated_at,
      f.brand_name, f.owner_user_id, f.status AS franchise_status, f.updated_at AS franchise_updated_at, p.publication_status,
      fp.id AS profile_id, fp.updated_at AS profile_updated_at
    FROM listing_edit_suggestions les JOIN franchises f ON f.id = les.franchise_id
    LEFT JOIN franchise_site_publications p ON p.franchise_id = les.franchise_id AND p.site_id = les.site_id
    LEFT JOIN franchisor_profiles fp ON fp.id = f.franchisor_profile_id WHERE les.id = 'e'`).get());
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 2;
});
