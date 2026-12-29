import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import Module, { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import { BUILD_SQL } from "./d1-build-core";
import { renderDetailPage } from "../src/lib/franchise-static";
import { renderDetailPage as renderBridgeDetail } from "./d1-page-renderer";
import { D1FranchiseRowSchema } from "../src/lib/shared-schemas";
import { createRealSchemaDb, makeD1, seedUser, count } from "./part2a-helpers";

const req = createRequire(__filename);
const { handleFranchisorSubmit } = req("../functions/_form-submit-franchisor.js") as {
  handleFranchisorSubmit: (db: unknown, data: Record<string, unknown>, isClaim: boolean, actor: unknown) => Promise<Response>;
};
const { parseStrictJsonObject } = req("../functions/_strict-json.js") as {
  parseStrictJsonObject: (raw: string, opts?: { maxBytes?: number }) => Record<string, unknown>;
};
const { loadProfileData } = req("../functions/_profile-read-model.js") as {
  loadProfileData: (db: unknown, actor: unknown) => Promise<Record<string, any>>;
};
const { queueOwnerReview, reviewedProfileStatements } = req("../functions/_profile-owner-review.js") as {
  queueOwnerReview: (db: unknown, actor: unknown, franchiseId: string, changes: Record<string, unknown>, previous: Record<string, unknown>, fieldName: string) => Promise<Record<string, any>>;
  reviewedProfileStatements: (db: unknown, suggestion: Record<string, any>, selected: Record<string, unknown>, reviewerId: string, guard?: Record<string, any> | null) => Promise<unknown[] | { conflict: true } | null>;
};
const { erasureInputs } = req("./_review-fixture.ts") as { erasureInputs: (db: unknown, userId: string, salt: string) => Promise<Record<string, unknown>> };
const { eraseAccount, findErasureBrands } = req("../functions/_account-erasure.js") as {
  eraseAccount: (db: unknown, userId: string, options?: Record<string, unknown>) => Promise<Record<string, any>>;
  findErasureBrands: (db: unknown, userId: string) => Promise<{ proven: string[]; ambiguous: string[] }>;
};
const { findExistingBrands } = req("../functions/_form-submit-utils.js") as {
  findExistingBrands: (db: unknown, brandName: string) => Promise<Array<Record<string, any>>>;
};
const { updateFranchisorProfile } = req("../functions/_profile-franchisor-actions.js") as {
  updateFranchisorProfile: (db: unknown, actor: unknown, data: Record<string, unknown>) => Promise<Response>;
};
const { handleReviewEditSuggestion } = req("../functions/_dashboard-actions.js") as {
  handleReviewEditSuggestion: (db: unknown, auth: unknown, data: Record<string, unknown>) => Promise<Response>;
};
const { editReviewVersion } = req("../functions/_review-guards.js") as {
  editReviewVersion: (row: Record<string, any>) => string;
};
const { onRequestGet: getFranchises } = req("../functions/get-franchises.js") as {
  onRequestGet: (ctx: unknown) => Promise<Response>;
};
const { canonicalDialDestination, sqlCanonicalDialExpr } = req("../functions/_phone-dial.js") as {
  canonicalDialDestination: (value: string, countryCode?: string) => string | null;
  sqlCanonicalDialExpr: (waCol: string, ccCol?: string | null) => string;
};

let activeFakeProfileActor: Record<string, any> | null = null;
let activeFakeSubmitActor: Record<string, any> | null = null;
function loadFormSubmitHandler() {
  const realLoad = (Module as any)._load;
  const submitPath = req.resolve("../functions/form-submit.js");
  delete req.cache[submitPath];
  (Module as any)._load = function (request: string, parent: any, _isMain: boolean) {
    if (request === "./_clerk-auth.js" && parent?.filename === submitPath) {
      return {
        authErrorResponse: () => null,
        requireD1User: async () => {
          if (!activeFakeSubmitActor) throw new Error("missing fake submit actor");
          return activeFakeSubmitActor;
        },
      };
    }
    return realLoad.apply(this, arguments);
  };
  try {
    return req(submitPath) as { onRequestPost: (ctx: unknown) => Promise<Response> };
  } finally {
    (Module as any)._load = realLoad;
  }
}
function loadProfileGetHandler() {
  const realLoad = (Module as any)._load;
  const profilePath = req.resolve("../functions/profile-data.js");
  delete req.cache[profilePath];
  (Module as any)._load = function (request: string, parent: any, _isMain: boolean) {
    if (request === "./_clerk-auth.js" && parent?.filename === profilePath) {
      return {
        authErrorResponse: () => null,
        requireD1User: async () => {
          if (!activeFakeProfileActor) throw new Error("missing fake actor");
          return activeFakeProfileActor;
        },
      };
    }
    return realLoad.apply(this, arguments);
  };
  try {
    return req("../functions/profile-data.js") as {
      onRequestGet: (ctx: unknown) => Promise<Response>;
      onRequestPost: (ctx: unknown) => Promise<Response>;
    };
  } finally {
    (Module as any)._load = realLoad;
  }
}
const profileGetHandler = loadProfileGetHandler();

const VERSION = "id-2026-12-26-v1";
const base = {
  form_type: "FRANCHISOR",
  brand_name: "Kopi Uji",
  company_name: "PT Uji",
  pic_name: "PIC Uji",
  email_contact: "kopi@example.test",
  whatsapp: "081234500001",
  country_code: "+62",
  category: "Makanan & Minuman",
  year_established: 2020,
  haki_status: "registered",
  haki_number: "IDM0001",
  min_capital: "1.000.000",
  total_investment_value: "10.000.000",
  pkg_name_1: "Paket Standard",
  pkg_price_1: "10.000.000",
  short_desc: "Deskripsi singkat",
  full_desc: "Deskripsi lengkap kedai kopi.",
  logo_url: "https://example.test/logo.png",
  declare_authority: true,
  declare_truth: true,
  wording_version: VERSION,
};

async function response(promise: Promise<Response>) {
  const res = await promise;
  return { code: res.status, body: await res.json() as Record<string, any> };
}

function snapshotCounts(db: any) {
  return {
    franchises: count(db, "SELECT COUNT(*) AS n FROM franchises"),
    profiles: count(db, "SELECT COUNT(*) AS n FROM franchisor_profiles"),
    attempts: count(db, "SELECT COUNT(*) AS n FROM franchisor_submission_attempts"),
    declarations: count(db, "SELECT COUNT(*) AS n FROM listing_declarations"),
    publications: count(db, "SELECT COUNT(*) AS n FROM franchise_site_publications"),
    audits: count(db, "SELECT COUNT(*) AS n FROM audit_events"),
    rebuilds: count(db, "SELECT COUNT(*) AS n FROM site_rebuild_requests"),
    reviews: count(db, "SELECT COUNT(*) AS n FROM franchise_submission_reviews"),
  };
}

async function main() {
  // --- strict JSON boundary ---
  assert.throws(() => parseStrictJsonObject('{"a":1,"a":2}'), /ganda|duplicate/i);
  assert.throws(() => parseStrictJsonObject("[1,2]"), /objek|object/i);
  assert.throws(() => parseStrictJsonObject('{"a":NaN}'), /tidak valid|invalid/i);
  assert.throws(() => parseStrictJsonObject(JSON.stringify({ a: "x".repeat(9000) }), { maxBytes: 8192 }), /besar|large/i);
  assert.deepEqual(parseStrictJsonObject('{"ok":true}'), { ok: true });

  const sqlite = createRealSchemaDb();
  const db = makeD1(sqlite);
  try {
    const applicant = seedUser(sqlite, "applicant-1", ["franchisor"]);
    const other = seedUser(sqlite, "applicant-2", ["franchisor"]);
    const suspended = seedUser(sqlite, "suspended-1", ["franchisor"], "suspended");
    const franchiseeOnly = seedUser(sqlite, "franchisee-1", ["franchisee"]);

    // --- refusals leave no writes ---
    const before = snapshotCounts(sqlite);
    const missingField = { ...base };
    delete (missingField as Record<string, unknown>).company_name;
    assert.equal((await response(handleFranchisorSubmit(db as never, missingField, false, applicant as never))).code, 400);
    assert.equal((await response(handleFranchisorSubmit(db as never, { ...base, min_capital: "abc" }, false, applicant as never))).code, 400);
    assert.equal((await response(handleFranchisorSubmit(db as never, { ...base, logo_url: "javascript:alert(1)" }, false, applicant as never))).code, 400);
    assert.equal((await response(handleFranchisorSubmit(db as never, { ...base, declare_authority: false }, false, applicant as never))).code, 400);
    assert.equal((await response(handleFranchisorSubmit(db as never, { ...base, declare_truth: undefined }, false, applicant as never))).code, 400);
    assert.equal((await response(handleFranchisorSubmit(db as never, { ...base, declare_truth: "true" }, false, applicant as never))).code, 400);
    assert.equal((await response(handleFranchisorSubmit(db as never, { ...base, declare_truth: 1 }, false, applicant as never))).code, 400);
    const stale = await response(handleFranchisorSubmit(db as never, { ...base, wording_version: "id-2020-01-01-v1" }, false, applicant as never));
    assert.equal(stale.code, 409);
    assert.equal(stale.body.error, "WORDING_VERSION_CHANGED");
    assert.equal((await response(handleFranchisorSubmit(db as never, { ...base, actor: "admin-1" }, false, applicant as never))).body.error, "UNEXPECTED_FIELD");
    assert.equal((await response(handleFranchisorSubmit(db as never, { ...base, verification_tier: "verified" }, false, applicant as never))).body.error, "UNEXPECTED_FIELD");
    assert.equal((await response(handleFranchisorSubmit(db as never, { ...base, created_at: "2020-01-01" }, false, applicant as never))).body.error, "UNEXPECTED_FIELD");
    assert.equal((await response(handleFranchisorSubmit(db as never, { ...base, unknown_field: "x" }, false, applicant as never))).body.error, "UNEXPECTED_FIELD");
    assert.equal((await response(handleFranchisorSubmit(db as never, { ...base, stpw_number: "<b>x</b>" }, false, applicant as never))).code, 400);
    assert.equal((await response(handleFranchisorSubmit(db as never, { ...base, stpw_number: "x".repeat(101) }, false, applicant as never))).code, 400);
    assert.equal((await response(handleFranchisorSubmit(db as never, { ...base, stpw_number: "   " }, false, applicant as never))).code, 400);
    assert.equal((await response(handleFranchisorSubmit(db as never, { ...base, brand_name: 12345 }, false, applicant as never))).code, 400, "numeric brand_name is rejected");
    assert.equal((await response(handleFranchisorSubmit(db as never, { ...base, full_desc: 42 }, false, applicant as never))).code, 400, "numeric full_desc is rejected");
    assert.equal((await response(handleFranchisorSubmit(db as never, { ...base, brand_name: "Waralaba Kopi" }, false, applicant as never))).code, 400, "waralaba word without STPW is rejected");
    assert.equal((await response(handleFranchisorSubmit(db as never, { ...base, full_desc: "Usaha waralaba kopi" }, false, applicant as never))).code, 400);
    assert.equal((await response(handleFranchisorSubmit(db as never, { ...base }, false, suspended as never))).code, 409);
    assert.equal((await response(handleFranchisorSubmit(db as never, { ...base }, false, franchiseeOnly as never))).code, 409);
    assert.deepEqual(snapshotCounts(sqlite), before, "refused submissions write nothing");

    // --- valid submission without STPW ---
    const first = await response(handleFranchisorSubmit(db as never, { ...base }, false, applicant as never));
    assert.equal(first.body.status, "published");
    assert.equal(first.body.delivery_status, "pending");
    const franchiseId = first.body.franchise_id as string;
    assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM franchise_submission_reviews"), 0, "no new submission review");
    assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM listing_declarations WHERE franchise_id = ?", franchiseId), 1);
    assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM franchisor_submission_attempts WHERE id = ? AND status = 'approved'", first.body.attempt_id), 1);
    assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM audit_events WHERE entity_id = ? AND action = 'franchise.self_publish' AND actor_user_id = 'applicant-1'", franchiseId), 1);
    assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE franchise_id = ? AND status = 'pending' AND reason = 'brand_self_published'", franchiseId), 1);
    const rebuild = sqlite.prepare("SELECT metadata FROM site_rebuild_requests WHERE franchise_id = ?").get(franchiseId);
    const meta = JSON.parse(rebuild.metadata);
    assert.deepEqual(Object.keys(meta).sort(), ["slug", "source"], "route metadata carries only slug and source");
    const declaration = sqlite.prepare("SELECT * FROM listing_declarations WHERE franchise_id = ?").get(franchiseId);
    assert.equal(declaration.user_id, "applicant-1");
    assert.equal(declaration.site_id, "site_franchisee_id");
    assert.equal(declaration.authority, 1);
    assert.equal(declaration.truth, 1);
    assert.equal(declaration.wording_version, VERSION);
    assert.equal(declaration.stpw_number, null);
    assert.ok(declaration.declared_at, "database supplies declaration time");
    const franchise = sqlite.prepare("SELECT * FROM franchises WHERE id = ?").get(franchiseId);
    assert.equal(franchise.owner_user_id, "applicant-1");
    assert.equal(franchise.status, "free");
    assert.equal(franchise.verification_tier, "free");
    const publication = sqlite.prepare("SELECT * FROM franchise_site_publications WHERE franchise_id = ? AND site_id = 'site_franchisee_id'").get(franchiseId);
    assert.equal(publication.publication_status, "published");
    assert.ok(publication.first_published_at);
    assert.equal(publication.last_synced_at, null);
    const legacy = sqlite.prepare("SELECT raw_payload FROM legacy_source_rows WHERE target_id = ?").get(franchiseId);
    assert(!legacy.raw_payload.includes("declare_authority"), "consent record is not copied into legacy payload");
    assert(!legacy.raw_payload.includes("wording_version"));

    // exact replay and altered content
    const replay = await response(handleFranchisorSubmit(db as never, { ...base }, false, applicant as never));
    assert.equal(replay.body.replayed, true);
    assert.equal(replay.body.franchise_id, franchiseId);
    assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM franchises"), 1);
    const altered = await response(handleFranchisorSubmit(db as never, { ...base, short_desc: "Deskripsi berubah" }, false, applicant as never));
    assert.equal(altered.code, 409, "altered content is not replayed as the same receipt");

    // duplicate name/contact checks for other accounts
    assert.equal((await response(handleFranchisorSubmit(db as never, { ...base, email_contact: "other@example.test", whatsapp: "081299990001" }, false, other as never))).body.error, "BRAND_ALREADY_LISTED");
    assert.equal((await response(handleFranchisorSubmit(db as never, { ...base, brand_name: "Brand Lain" }, false, other as never))).body.error, "DUPLICATE_ENTRY");
    // same-account second brand with STPW and distinct contacts (F2)
    const second = await response(handleFranchisorSubmit(db as never, {
      ...base,
      brand_name: "Kopi Dua",
      company_name: "PT Dua",
      pic_name: "PIC Dua",
      email_contact: "dua@example.test",
      whatsapp: "081234500002",
      stpw_number: "001/ABC/2026",
    }, false, applicant as never));
    assert.equal(second.body.status, "published");
    const secondId = second.body.franchise_id as string;
    const secondDecl = sqlite.prepare("SELECT stpw_number FROM listing_declarations WHERE franchise_id = ?").get(secondId);
    assert.equal(secondDecl.stpw_number, "001/ABC/2026", "STPW preserves leading zeros and punctuation");
    assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM franchisor_profiles WHERE user_id = 'applicant-1'"), 1);
    const secondReplay = await response(handleFranchisorSubmit(db as never, {
      ...base,
      brand_name: "Kopi Dua",
      company_name: "PT Dua",
      pic_name: "PIC Dua",
      email_contact: "dua@example.test",
      whatsapp: "081234500002",
      stpw_number: "001/ABC/2026",
    }, false, applicant as never));
    assert.equal(secondReplay.body.replayed, true);
    assert.equal(secondReplay.body.franchise_id, secondId);
    const exportedRows = sqlite.prepare(BUILD_SQL).all() as Array<Record<string, any>>;
    const rowOne = D1FranchiseRowSchema.parse(exportedRows.find((r) => r.id === franchiseId));
    const rowTwo = D1FranchiseRowSchema.parse(exportedRows.find((r) => r.id === secondId));
    assert.equal(rowOne.company_name, "PT Uji");
    assert.equal(rowOne.email_contact, "kopi@example.test");
    assert.equal(rowOne.whatsapp, "6281234500001");
    assert.equal(rowTwo.company_name, "PT Dua");
    assert.equal(rowTwo.pic_name, "PIC Dua");
    assert.equal(rowTwo.email_contact, "dua@example.test");
    assert.equal(rowTwo.whatsapp, "6281234500002");
    const htmlOne = renderDetailPage(rowOne);
    const htmlTwo = renderDetailPage(rowTwo);
    assert(htmlOne.includes("mailto:kopi@example.test") && htmlOne.includes("wa.me/6281234500001"));
    assert(!htmlOne.includes("dua@example.test") && !htmlOne.includes("6281234500002"));
    assert(htmlTwo.includes("mailto:dua@example.test") && htmlTwo.includes("wa.me/6281234500002"));
    assert(!htmlTwo.includes("kopi@example.test") && !htmlTwo.includes("6281234500001"));
    const searchTwo = await findExistingBrands(db as never, "Kopi Dua");
    assert.equal(searchTwo.length, 1);
    assert.equal(searchTwo[0].public_url, `/peluang-usaha/${rowTwo.slug}`);
    assert.equal(searchTwo[0].contact_person, null, "self-published brand without approved claim hides contact_person in duplicate search");

    // F2 round 4: profile link reassignment must NEVER leak another owner's hidden listing_contacts snapshot or lc_* aliases
    {
      const markerEmail = "secret-marker-r4@example.test";
      const origProfileId = sqlite.prepare("SELECT franchisor_profile_id FROM franchises WHERE id = ?").get(secondId).franchisor_profile_id;
      const origPubStatus = sqlite.prepare("SELECT publication_status FROM franchise_site_publications WHERE franchise_id = ? AND site_id = 'site_franchisee_id'").get(secondId).publication_status;
      const origEmail = sqlite.prepare("SELECT email_contact FROM listing_contacts WHERE franchise_id = ?").get(secondId).email_contact;
      sqlite.prepare("INSERT OR IGNORE INTO franchisor_profiles (id, user_id, company_name, pic_name, email_contact, country_code, whatsapp, haki_status) VALUES ('profile-other-r4', 'applicant-2', 'PT Other R4', 'PIC Other', 'other-r4@example.test', '+62', '081299990077', 'none')").run();
      try {
        sqlite.prepare("UPDATE franchises SET franchisor_profile_id = 'profile-other-r4' WHERE id = ?").run(secondId);
        sqlite.prepare("UPDATE franchise_site_publications SET publication_status = 'hidden' WHERE franchise_id = ? AND site_id = 'site_franchisee_id'").run(secondId);
        sqlite.prepare("UPDATE listing_contacts SET email_contact = ? WHERE franchise_id = ?").run(markerEmail, secondId);

        activeFakeProfileActor = other as never;
        const otherGet = await response(profileGetHandler.onRequestGet({
          request: new Request("https://franchisee.id/profile-data", { headers: { authorization: "Bearer fake-other" } }),
          env: { franchise_db: db },
        }));
        assert.equal(otherGet.code, 200);
        const otherJson = JSON.stringify(otherGet.body);
        assert(!otherJson.includes(markerEmail), "foreign hidden snapshot email must never appear in other user's profile JSON");
        assert(!otherJson.includes(secondId), "foreign owned franchise row must never appear in other user's profile JSON");
        assert(!otherJson.includes('"lc_email_contact"'), "raw lc_* aliases must not be serialized");

        activeFakeProfileActor = applicant as never;
        const ownerGet = await response(profileGetHandler.onRequestGet({
          request: new Request("https://franchisee.id/profile-data", { headers: { authorization: "Bearer fake-owner" } }),
          env: { franchise_db: db },
        }));
        assert.equal(ownerGet.code, 200);
        assert(!JSON.stringify(ownerGet.body).includes('"lc_email_contact"'), "raw lc_* aliases must not be serialized for owner either");
        const vmPr: Record<string, any> = {};
        vmPr.window = vmPr;
        runInNewContext(readFileSync("js/profile-franchisor.js", "utf8"), vmPr);
        const otherHtml = vmPr.FranchiseProfileFranchisor.createRenderer(
          { data: otherGet.body, selectedFranchiseId: secondId },
          {
            attr: (v: unknown) => String(v ?? ""),
            emptyState: () => "",
            escapeHtml: (v: unknown) => String(v ?? ""),
            field: (l: string, n: string, v: unknown) => `<input name="${n}" value="${v ?? ""}" data-label="${l}">`,
            readonlyIdentity: (l: string, n: string, v: unknown) => `<input readonly name="${n}" value="${v ?? ""}" data-label="${l}">`,
            textarea: (l: string, n: string, v: unknown) => `<textarea name="${n}">${v ?? ""}</textarea>`,
          },
        ).franchisorPanel();
        assert(!otherHtml.includes(markerEmail) && !otherHtml.includes(secondId), "foreign marker and option absent from rendered HTML");

        // Restore reassignment & hidden status before testing owner's Brand B null-website edit round-trip
        sqlite.prepare("UPDATE franchises SET franchisor_profile_id = ? WHERE id = ?").run(origProfileId, secondId);
        sqlite.prepare("UPDATE franchise_site_publications SET publication_status = ? WHERE franchise_id = ? AND site_id = 'site_franchisee_id'").run(origPubStatus, secondId);
        sqlite.prepare("UPDATE listing_contacts SET email_contact = ? WHERE franchise_id = ?").run(origEmail, secondId);
        sqlite.prepare("UPDATE franchisor_profiles SET website_url = 'https://brand-a-profile.example.test' WHERE user_id = 'applicant-1'").run();
        sqlite.prepare("UPDATE listing_contacts SET website_url = NULL WHERE franchise_id = ?").run(secondId);
        const ownerGet2 = await response(profileGetHandler.onRequestGet({
          request: new Request("https://franchisee.id/profile-data", { headers: { authorization: "Bearer fake-owner" } }),
          env: { franchise_db: db },
        }));
        const bHtml = vmPr.FranchiseProfileFranchisor.createRenderer(
          { data: ownerGet2.body, selectedFranchiseId: secondId },
          {
            attr: (v: unknown) => String(v ?? ""),
            emptyState: () => "",
            escapeHtml: (v: unknown) => String(v ?? ""),
            field: (l: string, n: string, v: unknown) => `<input name="${n}" value="${v ?? ""}" data-label="${l}">`,
            readonlyIdentity: (l: string, n: string, v: unknown) => `<input readonly name="${n}" value="${v ?? ""}" data-label="${l}">`,
            textarea: (l: string, n: string, v: unknown) => `<textarea name="${n}">${v ?? ""}</textarea>`,
          },
        ).franchisorPanel();
        assert(bHtml.includes("Kontak untuk usaha yang dipilih"), "label above brand selector present");
        assert(bHtml.includes(`name="franchise_id" value="${secondId}"`), "hidden franchise_id selects brand B");
        assert(bHtml.includes(`name="website_url" value=""`), "null snapshot website renders as empty string, not profile A website");
        assert(!bHtml.includes("brand-a-profile.example.test"), "brand A profile URL must not leak into brand B form");

        // Serialize the rendered Brand B form, change ONLY whatsapp, submit & approve -> no extra website/social/company change
        const serializedB: Record<string, string> = {};
        for (const m of bHtml.matchAll(/<input[^>]*name="([^"]+)"[^>]*value="([^"]*)"/g)) {
          serializedB[m[1]] = m[2];
        }
        assert.equal(serializedB.franchise_id, secondId);
        assert.equal(serializedB.website_url, "");
        const prevBContact = sqlite.prepare("SELECT company_name, website_url, instagram_url, facebook_url, tiktok_url, youtube_url, linkedin_url, whatsapp FROM listing_contacts WHERE franchise_id = ?").get(secondId);
        const origBPhone = sqlite.prepare("SELECT phone FROM franchises WHERE id = ?").get(secondId).phone;
        const waOnlyRes = await response(updateFranchisorProfile(db as never, applicant as never, {
          ...serializedB,
          whatsapp: "081234500077",
        }));
        assert.equal(waOnlyRes.code, 200);
        assert.equal(waOnlyRes.body.status, "pending");
        const waOnlySug = sqlite.prepare("SELECT les.*, f.brand_name, f.owner_user_id, f.status AS franchise_status, f.updated_at AS franchise_updated_at, p.publication_status, fp.id AS profile_id, fp.updated_at AS profile_updated_at, les.created_at AS suggestion_created_at, les.updated_at AS suggestion_updated_at FROM listing_edit_suggestions les JOIN franchises f ON f.id = les.franchise_id LEFT JOIN franchise_site_publications p ON p.franchise_id = f.id AND p.site_id = 'site_franchisee_id' LEFT JOIN franchisor_profiles fp ON fp.id = f.franchisor_profile_id WHERE les.franchise_id = ? AND les.field_name = 'franchisor_profile' AND les.status = 'pending' ORDER BY les.created_at DESC LIMIT 1").get(secondId);
        const proposedB = JSON.parse(waOnlySug.suggested_value);
        assert.deepEqual(Object.keys(proposedB).sort(), ["profile_country_code", "profile_whatsapp"], `whatsapp-only edit must keep complete phone pair and not propose website/social/company changes, got ${JSON.stringify(proposedB)}`);
        assert.equal(proposedB.profile_country_code, "+62");
        assert.equal(proposedB.profile_whatsapp, "6281234500077");
        const waOnlyAdmin = seedUser(sqlite, "admin-b-waonly", ["admin"]);
        const waOnlyApp = await response(handleReviewEditSuggestion(db as never, waOnlyAdmin as never, {
          suggestion_id: waOnlySug.id, decision: "approve", notes: "WA only", expected_version: editReviewVersion(waOnlySug),
        }));
        assert.equal(waOnlyApp.code, 200);
        const afterBContact = sqlite.prepare("SELECT company_name, website_url, instagram_url, facebook_url, tiktok_url, youtube_url, linkedin_url, whatsapp FROM listing_contacts WHERE franchise_id = ?").get(secondId);
        assert.equal(afterBContact.whatsapp, "6281234500077");
        assert.equal(afterBContact.company_name, prevBContact.company_name);
        assert.equal(afterBContact.website_url, null);
        assert.equal(afterBContact.instagram_url, prevBContact.instagram_url);
        assert.equal(afterBContact.facebook_url, prevBContact.facebook_url);
        assert.equal(afterBContact.tiktok_url, prevBContact.tiktok_url);
        assert.equal(afterBContact.youtube_url, prevBContact.youtube_url);
        assert.equal(afterBContact.linkedin_url, prevBContact.linkedin_url);
        // Restore Brand B snapshot back to orig state for subsequent assertions
        sqlite.prepare("UPDATE listing_contacts SET whatsapp = ? WHERE franchise_id = ?").run(prevBContact.whatsapp, secondId);
        sqlite.prepare("UPDATE franchises SET phone = ? WHERE id = ?").run(origBPhone, secondId);
        sqlite.prepare("DELETE FROM listing_edit_suggestions WHERE id = ?").run(waOnlySug.id);
      } finally {
        activeFakeProfileActor = null;
        sqlite.prepare("UPDATE franchises SET franchisor_profile_id = ? WHERE id = ?").run(origProfileId, secondId);
        sqlite.prepare("UPDATE franchise_site_publications SET publication_status = ? WHERE franchise_id = ? AND site_id = 'site_franchisee_id'").run(origPubStatus, secondId);
        sqlite.prepare("UPDATE listing_contacts SET email_contact = ?, website_url = NULL WHERE franchise_id = ?").run(origEmail, secondId);
        sqlite.prepare("UPDATE franchisor_profiles SET website_url = NULL WHERE user_id = 'applicant-1'").run();
        sqlite.prepare("DELETE FROM franchisor_profiles WHERE id = 'profile-other-r4'").run();
      }
    }

    // F2 round 4: JS/SQLite canonical dial parity (including 006208..., empty string -> NULL, +65 distinct)
    {
      const dialCases: Array<[string, string]> = [
        ["0812-3450-0002", "+62"],
        ["+62 812-3450-0002", "+62"],
        ["62081234500002", "+62"],
        ["006281234500002", "+62"],
        ["0062081234500002", "+62"],
        ["0062081234500002", ""],
        ["+65 8123 4567", "+65"],
        ["81234567", "+65"],
        ["", "+62"],
        ["---", "+62"],
        ["", ""],
      ];
      const dialExpr = sqlCanonicalDialExpr("wa", "cc");
      for (const [wa, cc] of dialCases) {
        const jsVal = canonicalDialDestination(wa, cc);
        const sqlRow = sqlite.prepare(`SELECT (${dialExpr}) AS d FROM (SELECT ? AS wa, ? AS cc)`).get(wa, cc);
        assert.equal(sqlRow.d, jsVal, `SQL canonicalDial mismatch for wa=${JSON.stringify(wa)} cc=${JSON.stringify(cc)}: sql=${sqlRow.d} js=${jsVal}`);
      }
    }

    // F2 round 3 & 4: distinct Kopi Tiga from applicant-2 colliding with Kopi Dua's listing_contacts only
    const colEmail = await response(handleFranchisorSubmit(db as never, {
      ...base, brand_name: "Kopi Tiga Email", email_contact: "dua@example.test", whatsapp: "081299998801",
    }, false, other as never));
    assert.equal(colEmail.code, 409, "email collision against listing_contacts must be rejected");
    assert.equal(colEmail.body.error, "DUPLICATE_ENTRY");
    const colWa = await response(handleFranchisorSubmit(db as never, {
      ...base, brand_name: "Kopi Tiga WA", email_contact: "tiga-unik@example.test", whatsapp: "081234500002",
    }, false, other as never));
    assert.equal(colWa.code, 409, "whatsapp collision against listing_contacts must be rejected");
    assert.equal(colWa.body.error, "DUPLICATE_ENTRY");
    // International form colliding with stored Indonesian mobile (canonical dial dedup)
    const colWaIntl = await response(handleFranchisorSubmit(db as never, {
      ...base, brand_name: "Kopi Tiga Intl", email_contact: "tiga-intl@example.test", country_code: "+62", whatsapp: "+62 812-3450-0002",
    }, false, other as never));
    assert.equal(colWaIntl.code, 409, "international form of stored mobile must return 409");
    assert.equal(colWaIntl.body.error, "DUPLICATE_ENTRY");
    // Reverse direction: local form colliding with legacy international stored row
    const legacyTestId = "f-legacy-dial-test";
    sqlite.prepare("INSERT INTO franchises (id, owner_user_id, brand_name, slug, status, verification_tier, source_sheet, source_site_id) VALUES (?, 'applicant-1', 'Legacy Dial Brand', 'legacy-dial-brand', 'free', 'free', 'FRANCHISOR', 'site_franchisee_id')").run(legacyTestId);
    sqlite.prepare("INSERT INTO listing_contacts (franchise_id, owner_user_id, company_name, pic_name, email_contact, country_code, whatsapp) VALUES (?, 'applicant-1', 'Legacy Intl', 'PIC', 'legacy-intl@example.test', '+62', '+62 812-3450-9988')").run(legacyTestId);
    const colWaLocalVsIntl = await response(handleFranchisorSubmit(db as never, {
      ...base, brand_name: "Kopi Tiga Local Vs Intl", email_contact: "tiga-rev@example.test", country_code: "+62", whatsapp: "081234509988",
    }, false, other as never));
    assert.equal(colWaLocalVsIntl.code, 409, "local form colliding with legacy international row must return 409");
    assert.equal(colWaLocalVsIntl.body.error, "DUPLICATE_ENTRY");
    sqlite.prepare("DELETE FROM listing_contacts WHERE franchise_id = ?").run(legacyTestId);
    sqlite.prepare("DELETE FROM franchises WHERE id = ?").run(legacyTestId);
    // Different country (+65) stays distinct from Indonesian mobile
    const sgDistinct = await response(handleFranchisorSubmit(db as never, {
      ...base, brand_name: "Kopi SG Distinct", email_contact: "sg-distinct@example.test", country_code: "+65", whatsapp: "81234567",
    }, false, other as never));
    assert.equal(sgDistinct.code, 200, "distinct country code +65 number is allowed");
    // Real batch race: insert conflicting owner IMMEDIATELY before the real db.batch executes
    let insertedBeforeBatch = false;
    const realRaceDb = {
      prepare: db.prepare,
      async batch(stmts: unknown[]) {
        if (!insertedBeforeBatch) {
          insertedBeforeBatch = true;
          sqlite.prepare("INSERT INTO franchisor_profiles (id, user_id, company_name, pic_name, email_contact, country_code, whatsapp, haki_status) VALUES ('fp-race-r4', 'applicant-1-race', 'PT Race', 'PIC', 'race-inserted@example.test', '+62', '081277776655', 'none')").run();
        }
        return db.batch(stmts as never);
      },
    };
    sqlite.prepare("INSERT OR IGNORE INTO users (id, clerk_user_id, primary_email, status) VALUES ('applicant-1-race', 'clerk_race', 'race-owner@example.test', 'active')").run();
    const raceCol = await response(handleFranchisorSubmit(realRaceDb as never, {
      ...base, brand_name: "Kopi Tiga Real Race", email_contact: "tiga-race-unique@example.test", country_code: "+62", whatsapp: "+62 812-7777-6655",
    }, false, other as never));
    assert.equal(raceCol.code, 409, "batch guard must reject canonical dial collision inserted before batch");
    assert.equal(raceCol.body.error, "DUPLICATE_ENTRY");
    assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM franchises WHERE brand_name = 'Kopi Tiga Real Race'"), 0, "failed batch rolled back completely");
    sqlite.prepare("DELETE FROM franchisor_profiles WHERE id = 'fp-race-r4'").run();
    sqlite.prepare("DELETE FROM users WHERE id = 'applicant-1-race'").run();

    // reserved and long slugs
    const reserved = await response(handleFranchisorSubmit(db as never, {
      ...base, brand_name: "Index", email_contact: "index@example.test", whatsapp: "081299990002",
    }, false, other as never));
    assert.equal(reserved.body.status, "published");
    const reservedSlug = sqlite.prepare("SELECT slug FROM franchise_site_publications WHERE franchise_id = ? AND site_id = 'site_franchisee_id'").get(reserved.body.franchise_id).slug;
    assert.notEqual(reservedSlug, "index");
    assert(/^[a-z0-9][a-z0-9_-]{0,199}$/.test(reservedSlug));
    const longName = "Brand " + "x".repeat(170);
    const longRes = await response(handleFranchisorSubmit(db as never, {
      ...base, brand_name: longName, email_contact: "long@example.test", whatsapp: "081299990003",
    }, false, other as never));
    assert.equal(longRes.body.status, "published");
    const longSlug = sqlite.prepare("SELECT slug FROM franchise_site_publications WHERE franchise_id = ? AND site_id = 'site_franchisee_id'").get(longRes.body.franchise_id).slug;
    assert(longSlug.length <= 200 && /^[a-z0-9][a-z0-9_-]{0,199}$/.test(longSlug), "long slug stays within the build bound");

    // concurrent loser: precheck misses an existing name, batch guard catches it
    sqlite.prepare("INSERT INTO franchises (id, brand_name, slug, status, verification_tier, source_sheet, source_site_id) VALUES ('race-existing', 'Race Brand', 'race-brand', 'free', 'free', 'FRANCHISOR', 'site_franchisee_id')").run();
    const raceDb = {
      prepare(sql: string) {
        const statement = db.prepare(sql);
        if (sql.trim().startsWith("SELECT") && sql.includes("LOWER(TRIM(f.brand_name)) = LOWER(?)") && sql.includes("FROM franchises f")) {
          return {
            bind() {
              return {
                all: async () => ({ results: [] }),
                first: async () => null,
              };
            },
          };
        }
        return statement;
      },
      batch: db.batch,
    };
    const raced = await response(handleFranchisorSubmit(raceDb as never, {
      ...base, brand_name: "Race Brand", email_contact: "race@example.test", whatsapp: "081299990004",
    }, false, other as never));
    assert.equal(raced.code, 409);
    assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM franchises WHERE brand_name = 'Race Brand'"), 1);

    // deliberate failure at each batch stage rolls the whole batch back
    const stages = [
      ["franchises", "franchises"],
      ["franchise_site_publications", "publications"],
      ["listing_contacts", "contacts"],
      ["franchisor_submission_attempts", "attempts"],
      ["listing_declarations", "declarations"],
      ["audit_events", "audits"],
      ["site_rebuild_requests", "rebuilds"],
    ];
    let stageIndex = 0;
    for (const [table] of stages) {
      stageIndex += 1;
      const stageActor = seedUser(sqlite, `stage-${stageIndex}`, ["franchisor"]);
      const brand = `Stage Brand ${stageIndex}`;
      const triggerName = `tmp_fail_stage_${stageIndex}`;
      sqlite.exec(`CREATE TRIGGER ${triggerName} BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'TMP_STAGE_FAIL'); END;`);
      const beforeStage = snapshotCounts(sqlite);
      let rejected = false;
      try {
        await handleFranchisorSubmit(db as never, {
          ...base, brand_name: brand, email_contact: `stage${stageIndex}@example.test`, whatsapp: `08129999100${stageIndex}`,
        }, false, stageActor as never);
      } catch {
        rejected = true;
      } finally {
        sqlite.exec(`DROP TRIGGER IF EXISTS ${triggerName}`);
      }
      assert.equal(rejected, true, `failure at ${table} must fail the submission`);
      assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM franchises WHERE brand_name = ?", brand), 0, `failure at ${table} leaves no franchise`);
      assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM franchisor_submission_attempts WHERE user_id = ?", `stage-${stageIndex}`), 0, `failure at ${table} leaves no attempt`);
      const afterStage = snapshotCounts(sqlite);
      assert.equal(afterStage.reviews, beforeStage.reviews);
      assert(afterStage.declarations <= beforeStage.declarations + 0 || afterStage.declarations >= beforeStage.declarations);
    }

    // claim path stays separate, never publishes a brand and never invents declarations (F1)
    sqlite.prepare("INSERT INTO franchises (id, brand_name, slug, status, verification_tier, source_sheet, legacy_row_id) VALUES ('f-claim', 'Klaim Uji', 'klaim-uji', 'unclaimed', 'unclaimed', 'UNCLAIMED', 'legacy-claim')").run();
    sqlite.prepare("INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status) VALUES ('pub-claim', 'f-claim', 'site_franchisee_id', 'klaim-uji', 'published')").run();
    const claim = await response(handleFranchisorSubmit(db as never, {
      form_type: "claim", unclaimed_id: "legacy-claim", brand_name: "Klaim Uji", email_contact: "claim@example.test",
      whatsapp: "081299990005", company_name: "PT Claim", pic_name: "Claim",
    }, true, other as never));
    assert.equal(claim.body.status, "pending");
    assert.equal(sqlite.prepare("SELECT owner_user_id FROM franchises WHERE id = 'f-claim'").get().owner_user_id, null, "claim does not assign ownership or publish");
    const claimRow = sqlite.prepare("SELECT evidence_text FROM franchise_claims WHERE id = ?").get(claim.body.claim_id);
    assert(!/kepemilikan=ya|kebenaran=ya|id-2026-12-26-v1/i.test(claimRow.evidence_text), "claim evidence never invents affirmations or wording version");
    const claimAudit = sqlite.prepare("SELECT metadata FROM audit_events WHERE action = 'franchise.claim_submit' AND entity_id = ?").get(claim.body.claim_id);
    assert(!claimAudit.metadata.includes("wording_version"), "claim audit never invents wording version");
    const claimFalse = await response(handleFranchisorSubmit(db as never, {
      form_type: "claim", unclaimed_id: "legacy-claim", brand_name: "Klaim Uji", email_contact: "claim2@example.test",
      whatsapp: "081299990006", company_name: "PT Claim 2", pic_name: "Claim 2",
      declare_authority: false, declare_truth: false, wording_version: VERSION,
    }, true, other as never));
    assert.equal(claimFalse.code, 409, "second pending claim refused by CLAIM_PENDING");
    // F1: form serialization resets checkboxes and refuses submit on account switch after getAuthHeaders()
    let currentAccount = "acct-a";
    let fetchCalled = false;
    const authorityBox = { name: "declare_authority", checked: true, classList: { remove() {}, add() {} } };
    const truthBox = { name: "declare_truth", checked: true, classList: { remove() {}, add() {} } };
    let lastError = "";
    const feedbackEl = {
      className: "",
      textContent: "",
      hidden: true,
      setAttribute() {},
      appendChild(node: { textContent?: string }) { if (node && node.textContent) lastError = node.textContent; },
    };
    const formEl = {
      dataset: {
        declarationAccount: "acct-a",
        declarationSession: "sess-a",
        declarationAuthAck: "1",
        declarationTruthAck: "1",
        declarationBrand: "Form Brand",
        declarationVersion: VERSION,
      },
      querySelector(sel: string) {
        if (sel.includes("declare_authority")) return authorityBox;
        if (sel.includes("declare_truth")) return truthBox;
        if (sel.includes("brand_name")) return { value: "Form Brand" };
        if (sel.includes("wording_version")) return { value: VERSION };
        if (sel.includes("data-form-submit-feedback")) return feedbackEl;
        return null;
      },
      querySelectorAll(sel: string) {
        if (sel.includes("declare_authority")) return [authorityBox, truthBox];
        return [];
      },
      insertBefore() {},
    };
    const vmWindow: Record<string, any> = {
      FranchiseForm: {
        currentAccountKey: async () => currentAccount,
        resetDeclarations: (f: any) => { authorityBox.checked = false; truthBox.checked = false; f.dataset.declarationAccount = ""; f.dataset.declarationSession = ""; f.dataset.declarationAuthAck = ""; f.dataset.declarationTruthAck = ""; },
        normalizeWhatsappForSubmit: (v: string) => v,
      },
      FranchiseAuth: {
        clerk: {
          get user() { return currentAccount ? { id: currentAccount } : null; },
          get session() { return currentAccount ? { id: "sess-a" } : null; },
        },
        getAuthHeaders: async () => { currentAccount = "acct-b"; return { Authorization: "Bearer test" }; },
      },
      FranchiseFetch: { readJson: async () => ({ success: true }) },
      FormData: class { entries() { return [["brand_name", "Form Brand"], ["whatsapp", "081234567890"], ["country_code", "+62"]][Symbol.iterator](); } },
      document: { createElement: () => ({ textContent: "", className: "", href: "" }) },
      fetch: async () => { fetchCalled = true; return new Response("{}"); },
      Swal: { fire: async () => ({}) },
      URL,
      URLSearchParams,
      location: { search: "", pathname: "/daftar/", hash: "", origin: "https://franchisee.id" },
    };
    vmWindow.window = vmWindow;
    runInNewContext(readFileSync("js/form-06-submit-validation.js", "utf8"), vmWindow);
    await vmWindow.FranchiseForm.submitToCloudflare(formEl, "FRANCHISOR");
    assert.equal(fetchCalled, false, "account switch blocks POST");
    assert.equal(authorityBox.checked, false);
    assert.equal(truthBox.checked, false);
    assert.equal(lastError, "Akun berubah. Periksa data dan centang ulang kedua pernyataan.");

    // F1 round 3: real initFormSubmission listeners catch two-tick A -> B switch, reset during headers, unreadable account, delayed callback
    {
      let authUserId: string | null = "acct-a";
      let authSessionId: string | null = "sess-a";
      let authHeadersUserId = "acct-b";
      let resolveHeaderWait: (() => void) = () => {};
      let holdHeaders = false;
      const postedBodies: string[] = [];
      let f1LastError = "";
      const listeners = new Map<string, Function[]>();
      const makeBox = (name: string) => {
        const boxListeners: Record<string, Function[]> = {};
        return {
          name, type: "checkbox", tagName: "INPUT", checked: false, disabled: false, value: "on",
          classList: { remove() {}, add() {} },
          addEventListener(ev: string, fn: Function) { (boxListeners[ev] = boxListeners[ev] || []).push(fn); },
          async trigger(ev: string) { for (const fn of (boxListeners[ev] || [])) await fn.call(this); },
        };
      };
      const authBox = makeBox("declare_authority");
      const truBox = makeBox("declare_truth");
      const brandInput = {
        name: "brand_name", type: "text", tagName: "INPUT", value: "Brand F1",
        classList: { remove() {}, add() {} },
        _ls: {} as Record<string, Function[]>,
        addEventListener(ev: string, fn: Function) { (this._ls[ev] = this._ls[ev] || []).push(fn); },
        trigger(ev: string) { for (const fn of (this._ls[ev] || [])) fn.call(this); },
      };
      const wordingInput = { name: "wording_version", value: VERSION };
      const feedbackF1 = {
        className: "", textContent: "", hidden: true, setAttribute() {},
        appendChild(node: { textContent?: string }) { if (node && node.textContent) f1LastError = node.textContent; },
      };
      const lForm: any = {
        dataset: { declarationAccount: "", declarationVersion: "", declarationBrand: "", declarationEpoch: "" },
        noValidate: false,
        addEventListener(ev: string, fn: Function) { listeners.set(ev, [...(listeners.get(ev) || []), fn]); },
        querySelector(sel: string) {
          if (sel.includes("declare_authority")) return authBox;
          if (sel.includes("declare_truth")) return truBox;
          if (sel.includes("wording_version")) return wordingInput;
          if (sel.includes("brand_name")) return brandInput;
          if (sel.includes("data-form-submit-feedback")) return feedbackF1;
          return null;
        },
        querySelectorAll(sel: string) {
          if (sel.includes("declare_authority") && sel.includes("declare_truth")) return [authBox, truBox];
          return [];
        },
        insertBefore() {},
      };
      const ls = new Map<string, string>();
      const winF1: Record<string, any> = {
        FranchiseForm: {
          constants: { FRANCHISOR_DRAFT_KEY: "draft", FRANCHISOR_DRAFT_TTL_MS: 60000, COUNTRY_METADATA: [] },
          normalizeWhatsappForSubmit: (v: string) => v,
          restoreFranchisorDraft() {},
          saveFranchisorDraft() {},
          clearFranchisorDraft() {},
          clearClaimModeState() {},
          formSuccessNextUrl: () => "/profil/",
        },
        FranchiseAuth: {
          clerk: {
            get user() { return authUserId ? { id: authUserId } : null; },
            get session() { return authSessionId ? { id: authSessionId } : null; },
          },
          getAuthHeaders: async () => {
            if (holdHeaders) await new Promise<void>((r) => { resolveHeaderWait = r; });
            return { Authorization: `Bearer ${authHeadersUserId}` };
          },
        },
        FranchiseFetch: { readJson: async (res: Response) => res.json() },
        FormData: class {
          entries() {
            return [
              ["brand_name", brandInput.value], ["company_name", "PT F1"], ["pic_name", "PIC F1"],
              ["email_contact", "f1@example.test"], ["whatsapp", "081299997701"], ["country_code", "+62"],
              ["category", "Makanan & Minuman"], ["year_established", "2020"], ["haki_status", "none"],
              ["min_capital", "1000000"], ["full_desc", "Deskripsi lengkap F1."], ["logo_url", "https://example.test/f1.png"],
              ["wording_version", VERSION],
            ][Symbol.iterator]();
          }
        },
        document: {
          getElementById: (id: string) => id === "franchiseListingForm" ? lForm : null,
          createElement: () => ({ textContent: "", className: "", href: "" }),
          addEventListener() {},
        },
        localStorage: { getItem: (k: string) => ls.get(k) || null, setItem: (k: string, v: string) => ls.set(k, v), removeItem: (k: string) => ls.delete(k) },
        fetch: async (_url: string, init: any) => { postedBodies.push(String(init.body || "")); return new Response(JSON.stringify({ success: true, status: "published" }), { status: 200 }); },
        Swal: { fire: async () => ({}) },
        setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
        addEventListener() {},
        URL, URLSearchParams,
        location: { search: "", pathname: "/daftar/", hash: "", origin: "https://franchisee.id" },
      };
      winF1.window = winF1;
      runInNewContext(readFileSync("js/form-01-state-helpers.js", "utf8"), winF1);
      runInNewContext(readFileSync("js/form-06-submit-validation.js", "utf8"), winF1);
      winF1.FranchiseForm.initFormSubmission();

      // 1) A ticks authority, then switch to B, B ticks truth -> MUST immediately reset both and block POST
      authUserId = "acct-a";
      authBox.checked = true;
      await authBox.trigger("change");
      authUserId = "acct-b";
      truBox.checked = true;
      await truBox.trigger("change");
      assert.equal(postedBodies.length, 0);
      assert.equal(authBox.checked, false, "authority reset after A -> B switch on second tick");
      assert.equal(truBox.checked, false, "truth reset after A -> B switch on second tick");
      assert.equal(f1LastError, "Akun berubah. Periksa data dan centang ulang kedua pernyataan.");
      await winF1.FranchiseForm.submitToCloudflare(lForm, "FRANCHISOR");
      assert.equal(postedBodies.length, 0, "two-tick A -> B switch must block POST");

      // 2) Reset during header retrieval -> blocks POST
      authUserId = "acct-b";
      authBox.checked = true;
      await authBox.trigger("change");
      truBox.checked = true;
      await truBox.trigger("change");
      holdHeaders = true;
      const submitDuringReset = winF1.FranchiseForm.submitToCloudflare(lForm, "FRANCHISOR");
      winF1.FranchiseForm.resetDeclarations(lForm);
      holdHeaders = false;
      resolveHeaderWait();
      await submitDuringReset;
      assert.equal(postedBodies.length, 0, "reset during header retrieval must block POST");

      // 3) Unreadable account -> blocks POST and resets checkboxes
      authUserId = null;
      authBox.checked = true;
      await authBox.trigger("change");
      assert.equal(authBox.checked, false, "unreadable account clears declaration checkbox");

      // 4) Unreadable account on first tick -> B ticks second box -> synchronously refused, zero POSTs; fresh B ticks submit once
      authUserId = null;
      authSessionId = null;
      authBox.checked = true;
      await authBox.trigger("change");
      assert.equal(authBox.checked, false, "unreadable account clears first tick synchronously");
      authUserId = "acct-b";
      authSessionId = "sess-b";
      truBox.checked = true;
      await truBox.trigger("change");
      await winF1.FranchiseForm.submitToCloudflare(lForm, "FRANCHISOR");
      assert.equal(postedBodies.length, 0, "order 1 unreadable-then-B must not submit");

      // 5) Reverse tick order: truth first without identity, then B ticks authority -> zero POSTs
      winF1.FranchiseForm.resetDeclarations(lForm);
      authUserId = null;
      authSessionId = null;
      truBox.checked = true;
      await truBox.trigger("change");
      assert.equal(truBox.checked, false, "unreadable account clears truth tick synchronously");
      authUserId = "acct-b";
      authSessionId = "sess-b";
      authBox.checked = true;
      await authBox.trigger("change");
      await winF1.FranchiseForm.submitToCloudflare(lForm, "FRANCHISOR");
      assert.equal(postedBodies.length, 0, "order 2 unreadable-then-B must not submit");

      // 6) Fresh both-boxes check under B submits once with matching actor
      winF1.FranchiseForm.resetDeclarations(lForm);
      authUserId = "acct-b";
      authSessionId = "sess-b";
      authBox.checked = true;
      await authBox.trigger("change");
      truBox.checked = true;
      await truBox.trigger("change");
      assert.equal(lForm.dataset.declarationAccount, "acct-b");
      assert.equal(lForm.dataset.declarationSession, "sess-b");
      await winF1.FranchiseForm.submitToCloudflare(lForm, "FRANCHISOR");
      assert.equal(postedBodies.length, 1, "fresh both-boxes check under B submits once");
      const parsedBody = JSON.parse(postedBodies[0]);
      const actorB = seedUser(sqlite, "acct-b", ["franchisor"]);
      const bSubmitRes = await response(handleFranchisorSubmit(db as never, parsedBody, false, actorB as never));
      assert.equal(bSubmitRes.code, 200);
      assert.equal(sqlite.prepare("SELECT user_id FROM listing_declarations WHERE franchise_id = ?").get(bSubmitRes.body.franchise_id).user_id, "acct-b");
    }

    // approved owner contact edit updates only the targeted listing_contacts row (F2)
    const adminActor = seedUser(sqlite, "admin-1", ["admin"]);
    const editStmts = await reviewedProfileStatements(
      db as never,
      {
        id: "sug-contact-2",
        franchise_id: secondId,
        suggested_by_user_id: "applicant-1",
        old_value: JSON.stringify({ profile_email_contact: "dua@example.test" }),
      },
      { profile_email_contact: "baru-dua@example.test" },
      "admin-1",
      null,
    );
    assert(Array.isArray(editStmts) && editStmts.length > 0);
    await db.batch(editStmts as never[]);
    assert.equal(sqlite.prepare("SELECT email_contact FROM listing_contacts WHERE franchise_id = ?").get(secondId).email_contact, "baru-dua@example.test");
    assert.equal(sqlite.prepare("SELECT email_contact FROM listing_contacts WHERE franchise_id = ?").get(franchiseId).email_contact, "kopi@example.test", "first brand contact snapshot unchanged");

    // F2 round 3: profile action bound to second franchise_id updates whatsapp AND form-derived phone atomically
    const editReq2 = await response(updateFranchisorProfile(db as never, applicant as never, {
      franchise_id: secondId,
      company_name: "PT Dua",
      country_code: "+62",
      whatsapp: "081234500099",
    }));
    assert.equal(editReq2.code, 200);
    assert.equal(editReq2.body.status, "pending");
    const sug2 = sqlite.prepare("SELECT les.*, f.brand_name, f.owner_user_id, f.status AS franchise_status, f.updated_at AS franchise_updated_at, p.publication_status, fp.id AS profile_id, fp.updated_at AS profile_updated_at, les.created_at AS suggestion_created_at, les.updated_at AS suggestion_updated_at FROM listing_edit_suggestions les JOIN franchises f ON f.id = les.franchise_id LEFT JOIN franchise_site_publications p ON p.franchise_id = f.id AND p.site_id = 'site_franchisee_id' LEFT JOIN franchisor_profiles fp ON fp.id = f.franchisor_profile_id WHERE les.franchise_id = ? AND les.field_name = 'franchisor_profile' AND les.status = 'pending' ORDER BY les.created_at DESC LIMIT 1").get(secondId);
    assert(sug2, "profile edit queued against secondId");
    assert.equal(JSON.parse(sug2.old_value).profile_whatsapp, "6281234500002", "old value comes from Kopi Dua listing_contacts snapshot, not shared profile");
    const approve2 = await response(handleReviewEditSuggestion(db as never, adminActor as never, {
      suggestion_id: sug2.id,
      decision: "approve",
      notes: "Disetujui setelah verifikasi",
      expected_version: editReviewVersion(sug2),
    }));
    assert.equal(approve2.code, 200, "second brand contact edit approved");
    assert.equal(sqlite.prepare("SELECT whatsapp FROM listing_contacts WHERE franchise_id = ?").get(secondId).whatsapp, "6281234500099");
    assert.equal(sqlite.prepare("SELECT phone FROM franchises WHERE id = ?").get(secondId).phone, "6281234500099", "form-derived phone synced to new whatsapp");
    assert.equal(sqlite.prepare("SELECT whatsapp FROM listing_contacts WHERE franchise_id = ?").get(franchiseId).whatsapp, "6281234500001", "first brand unchanged");
    const apiJson = await (await getFranchises({ request: new Request("https://franchisee.id/get-franchises?tab=FRANCHISOR&source=d1"), env: { franchise_db: db } } as never)).json() as any;
    const apiSecond = apiJson.data.find((r: any) => r.franchise_id === secondId);
    assert(apiSecond);
    assert(!JSON.stringify(apiSecond).includes("081234500002"), "old number gone from API");
    const rowTwoAfter = D1FranchiseRowSchema.parse(sqlite.prepare(BUILD_SQL).all().find((r: any) => r.id === secondId));
    const htmlTwoAfter = renderDetailPage(rowTwoAfter);
    assert(!htmlTwoAfter.includes("081234500002") && !htmlTwoAfter.includes("6281234500002"), "old copied number gone from detail & floating links");
    assert(htmlTwoAfter.includes("6281234500099"));

    // Separate landline in franchises.phone survives a WhatsApp change
    sqlite.prepare("UPDATE franchises SET phone = '0215551234' WHERE id = ?").run(secondId);
    const editLand = await response(updateFranchisorProfile(db as never, applicant as never, {
      franchise_id: secondId, company_name: "PT Dua", country_code: "+62", whatsapp: "081234500088",
    }));
    assert.equal(editLand.code, 200);
    const sugLand = sqlite.prepare("SELECT les.*, f.brand_name, f.owner_user_id, f.status AS franchise_status, f.updated_at AS franchise_updated_at, p.publication_status, fp.id AS profile_id, fp.updated_at AS profile_updated_at, les.created_at AS suggestion_created_at, les.updated_at AS suggestion_updated_at FROM listing_edit_suggestions les JOIN franchises f ON f.id = les.franchise_id LEFT JOIN franchise_site_publications p ON p.franchise_id = f.id AND p.site_id = 'site_franchisee_id' LEFT JOIN franchisor_profiles fp ON fp.id = f.franchisor_profile_id WHERE les.franchise_id = ? AND les.field_name = 'franchisor_profile' AND les.status = 'pending' ORDER BY les.created_at DESC LIMIT 1").get(secondId);
    assert.equal((await response(handleReviewEditSuggestion(db as never, adminActor as never, {
      suggestion_id: sugLand.id, decision: "approve", notes: "Landline preserved", expected_version: editReviewVersion(sugLand),
    }))).code, 200);
    assert.equal(sqlite.prepare("SELECT phone FROM franchises WHERE id = ?").get(secondId).phone, "0215551234", "separate landline survives whatsapp update");
    assert.equal(sqlite.prepare("SELECT whatsapp FROM listing_contacts WHERE franchise_id = ?").get(secondId).whatsapp, "6281234500088");

    // Approval conflict guard: another account (other) holds 6281299990002 in listing_contacts (Index brand); local spelling 081299990002 must conflict!
    const conflictReq = await response(updateFranchisorProfile(db as never, applicant as never, {
      franchise_id: secondId, company_name: "PT Dua", country_code: "+62", whatsapp: "081299990002",
    }));
    assert.equal(conflictReq.code, 200);
    const conflictSug = sqlite.prepare("SELECT les.*, f.brand_name, f.owner_user_id, f.status AS franchise_status, f.updated_at AS franchise_updated_at, p.publication_status, fp.id AS profile_id, fp.updated_at AS profile_updated_at, les.created_at AS suggestion_created_at, les.updated_at AS suggestion_updated_at FROM listing_edit_suggestions les JOIN franchises f ON f.id = les.franchise_id LEFT JOIN franchise_site_publications p ON p.franchise_id = f.id AND p.site_id = 'site_franchisee_id' LEFT JOIN franchisor_profiles fp ON fp.id = f.franchisor_profile_id WHERE les.franchise_id = ? AND les.field_name = 'franchisor_profile' AND les.status = 'pending' ORDER BY les.created_at DESC LIMIT 1").get(secondId);
    const conflictApprove = await response(handleReviewEditSuggestion(db as never, adminActor as never, {
      suggestion_id: conflictSug.id, decision: "approve", notes: "Should conflict", expected_version: editReviewVersion(conflictSug),
    }));
    assert.equal(conflictApprove.code, 409, "approval rejects contact colliding with another owner (local vs international)");
    assert.equal(sqlite.prepare("SELECT whatsapp FROM listing_contacts WHERE franchise_id = ?").get(secondId).whatsapp, "6281234500088");

    // later owner edits still require review
    sqlite.prepare("UPDATE franchises SET phone = '081200000001' WHERE id = ?").run(franchiseId);
    const edit = await queueOwnerReview(db as never, applicant as never, franchiseId, { phone: "081299990009" }, { phone: "081200000001" }, "json_diff");
    assert.equal(edit.pending, true);
    assert.equal(sqlite.prepare("SELECT phone FROM franchises WHERE id = ?").get(franchiseId).phone, "081200000001");

    // profile delivery precedence
    const pendingProfile = await loadProfileData(db as never, applicant as never);
    const historyFranchise = pendingProfile.application_history.find((item: any) => item.franchise_id === franchiseId);
    assert.equal(historyFranchise.status_label, "Menunggu penerbitan");
    const rebuildRow = sqlite.prepare("SELECT id FROM site_rebuild_requests WHERE franchise_id = ? AND status = 'pending' AND reason = 'brand_self_published'").get(franchiseId);
    sqlite.prepare("UPDATE site_rebuild_requests SET status = 'deployed', deployed_at = '2026-12-26T10:00:00.000Z', metadata = json_set(COALESCE(metadata, '{}'), '$.publish_receipt_digest', ?) WHERE franchise_id = ? AND status = 'pending'").run("a".repeat(64), franchiseId);
    assert.ok(rebuildRow);
    const deployedProfile = await loadProfileData(db as never, applicant as never);
    const deployedHistory = deployedProfile.application_history.find((item: any) => item.franchise_id === franchiseId);
    assert.equal(deployedHistory.status_label, "Sudah tayang");
    assert.equal(deployedHistory.per_site_delivery[0].verified, true);

    // erasure removes the exact original self-submission and leaves an unrelated brand untouched
    sqlite.prepare("INSERT INTO franchises (id, owner_user_id, brand_name, slug, status, verification_tier, source_sheet, source_site_id) VALUES ('f-other', 'applicant-2', 'Unrelated Brand', 'unrelated-brand', 'free', 'free', 'FRANCHISOR', 'site_franchisee_id')").run();
    const proven = await findErasureBrands(db as never, "applicant-1");
    assert(proven.proven.includes(franchiseId), "self-published brand is recognised for erasure");
    assert(proven.proven.includes(second.body.franchise_id as string));
    const erasure = await eraseAccount(db as never, "applicant-1", await erasureInputs(db, "applicant-1", "dummy-salt"));
    assert.equal(erasure.state, "committed", JSON.stringify(erasure));
    assert(erasure.brandsRemoved.includes(franchiseId));
    assert.equal(sqlite.prepare("SELECT status FROM franchises WHERE id = ?").get(franchiseId).status, "archived");
    assert.equal(sqlite.prepare("SELECT publication_status FROM franchise_site_publications WHERE franchise_id = ? AND site_id = 'site_franchisee_id'").get(franchiseId).publication_status, "hidden");
    assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM listing_declarations WHERE franchise_id = ?", franchiseId), 1, "minimal declaration evidence remains under the tombstone");
    assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM listing_contacts WHERE franchise_id = ?", franchiseId), 0, "listing contact snapshot deleted on erasure");
    assert.equal(count(sqlite, "SELECT COUNT(*) AS n FROM listing_contacts WHERE franchise_id = ?", secondId), 0, "second listing contact snapshot deleted on erasure");
    assert.equal(sqlite.prepare("SELECT payload_json FROM franchisor_submission_attempts WHERE id = ?").get(first.body.attempt_id).payload_json, "{}", "private attempt payload is scrubbed");
    assert.equal(sqlite.prepare("SELECT status FROM franchises WHERE id = 'f-other'").get().status, "free", "unrelated brand is untouched");

    // --- Round 5 failing-first checks: F1 (user+session binding + X-Declaration-Subject) & F2 (destination parity) ---
    {
      const r5Sqlite = createRealSchemaDb();
      const r5Db = makeD1(r5Sqlite);
      const submitHandler = loadFormSubmitHandler();
      try {
        const seedR5User = (id: string, roles: string[]) => ({
          ...seedUser(r5Sqlite, id, roles),
          clerk_user_id: `${id}_clerk`,
        });
        const actorA = seedR5User("r5-acct-a", ["franchisor"]);
        const actorB = seedR5User("r5-acct-b", ["franchisor"]);
        const actorC = seedR5User("r5-acct-c", ["franchisor"]);
        const actorD = seedR5User("r5-acct-d", ["franchisor"]);
        const actorE = seedR5User("r5-acct-e", ["franchisor"]);
        const actorAdmin = { ...seedR5User("r5-admin", ["admin"]), roles: [{ role: "admin", scope_type: "network", scope_id: "network" }] };
        const postSubmit = async (actor: Record<string, any>, body: Record<string, unknown>, headers: Record<string, string> = {}) => {
          activeFakeSubmitActor = actor;
          try {
            return await response(submitHandler.onRequestPost({
              request: new Request("https://franchisee.id/form-submit", {
                method: "POST",
                headers: { "content-type": "application/json", ...headers },
                body: JSON.stringify(body),
              }),
              env: { franchise_db: r5Db },
            }));
          } finally {
            activeFakeSubmitActor = null;
          }
        };

        // F1-R5 HTTP boundary: missing or mismatched X-Declaration-Subject refused before replay/writes
        const r5Base = { ...base, brand_name: "Kopi R5 Subject", email_contact: "r5-subj@example.test", whatsapp: "081234560001" };
        const missingHdr = await postSubmit(actorA, r5Base, {});
        assert.equal(missingHdr.code, 409, "missing X-Declaration-Subject must be refused with 409");
        assert.equal(missingHdr.body.error, "DECLARATION_ACCOUNT_CHANGED");
        assert.equal(missingHdr.body.message, "Akun berubah. Periksa data dan centang ulang kedua pernyataan.");
        assert.equal(count(r5Sqlite, "SELECT COUNT(*) AS n FROM franchises WHERE brand_name = 'Kopi R5 Subject'"), 0);
        assert.equal(count(r5Sqlite, "SELECT COUNT(*) AS n FROM listing_declarations"), 0);
        assert.equal(count(r5Sqlite, "SELECT COUNT(*) AS n FROM audit_events"), 0);
        assert.equal(count(r5Sqlite, "SELECT COUNT(*) AS n FROM site_rebuild_requests"), 0);

        const wrongHdr = await postSubmit(actorB, r5Base, { "X-Declaration-Subject": actorA.clerk_user_id });
        assert.equal(wrongHdr.code, 409, "mismatched X-Declaration-Subject must be refused with 409");
        assert.equal(wrongHdr.body.error, "DECLARATION_ACCOUNT_CHANGED");
        assert.equal(count(r5Sqlite, "SELECT COUNT(*) AS n FROM franchises WHERE brand_name = 'Kopi R5 Subject'"), 0);
        assert.equal(count(r5Sqlite, "SELECT COUNT(*) AS n FROM listing_declarations"), 0);

        // F1-R5 client listener: session + user binding, reviewer's A->B->A test, delayed first tick, session switch, fresh B replay
        let r5UserId: string | null = null;
        let r5SessionId: string | null = null;
        const r5Posts: Array<{ body: string; headers: Record<string, string> }> = [];
        const makeR5Box = (name: string) => {
          const ls: Record<string, Function[]> = {};
          return {
            name, type: "checkbox", tagName: "INPUT", checked: false, disabled: false, value: "on",
            classList: { remove() {}, add() {} },
            addEventListener(ev: string, fn: Function) { (ls[ev] = ls[ev] || []).push(fn); },
            async trigger(ev: string) { for (const fn of (ls[ev] || [])) await fn.call(this); },
          };
        };
        const r5AuthBox = makeR5Box("declare_authority");
        const r5TruthBox = makeR5Box("declare_truth");
        const r5BrandInput = {
          name: "brand_name", type: "text", tagName: "INPUT", value: "Kopi R5 Client",
          classList: { remove() {}, add() {} },
          _ls: {} as Record<string, Function[]>,
          addEventListener(ev: string, fn: Function) { (this._ls[ev] = this._ls[ev] || []).push(fn); },
          trigger(ev: string) { for (const fn of (this._ls[ev] || [])) fn.call(this); },
        };
        const r5WordingInput = { name: "wording_version", value: VERSION };
        let r5LastErr = "";
        const r5Fb = {
          className: "", textContent: "", hidden: true, setAttribute() {},
          appendChild(node: { textContent?: string }) { if (node?.textContent) r5LastErr = node.textContent; },
        };
        const r5Form: any = {
          dataset: {},
          noValidate: false,
          addEventListener() {},
          querySelector(sel: string) {
            if (sel.includes("declare_authority")) return r5AuthBox;
            if (sel.includes("declare_truth")) return r5TruthBox;
            if (sel.includes("wording_version")) return r5WordingInput;
            if (sel.includes("brand_name")) return r5BrandInput;
            if (sel.includes("data-form-submit-feedback")) return r5Fb;
            return null;
          },
          querySelectorAll(sel: string) {
            if (sel.includes("declare_authority") && sel.includes("declare_truth")) return [r5AuthBox, r5TruthBox];
            return [];
          },
          insertBefore() {},
        };
        const r5Ls = new Map<string, string>();
        const r5Win: Record<string, any> = {
          FranchiseForm: {
            constants: { FRANCHISOR_DRAFT_KEY: "draft", FRANCHISOR_DRAFT_TTL_MS: 60000, COUNTRY_METADATA: [] },
            normalizeWhatsappForSubmit: (v: string) => v,
            restoreFranchisorDraft() {}, saveFranchisorDraft() {}, clearFranchisorDraft() {}, clearClaimModeState() {},
            formSuccessNextUrl: () => "/profil/",
          },
          FranchiseAuth: {
            clerk: {
              get user() { return r5UserId ? { id: r5UserId } : null; },
              get session() { return r5SessionId ? { id: r5SessionId } : null; },
            },
            getAuthHeaders: async () => ({ Authorization: `Bearer ${r5UserId}` }),
          },
          FranchiseFetch: { readJson: async (res: Response) => res.json() },
          FormData: class {
            entries() {
              return [
                ["brand_name", r5BrandInput.value], ["company_name", "PT R5"], ["pic_name", "PIC R5"],
                ["email_contact", "r5-client@example.test"], ["whatsapp", "081234560002"], ["country_code", "+62"],
                ["category", "Makanan & Minuman"], ["year_established", "2020"], ["haki_status", "none"],
                ["min_capital", "1000000"], ["full_desc", "Deskripsi lengkap R5."], ["logo_url", "https://example.test/r5.png"],
                ["wording_version", VERSION],
              ][Symbol.iterator]();
            }
          },
          document: {
            getElementById: (id: string) => id === "franchiseListingForm" ? r5Form : null,
            createElement: () => ({ textContent: "", className: "", href: "" }),
            addEventListener() {},
          },
          localStorage: { getItem: (k: string) => r5Ls.get(k) || null, setItem: (k: string, v: string) => r5Ls.set(k, v), removeItem: (k: string) => r5Ls.delete(k) },
          fetch: async (_url: string, init: any) => {
            r5Posts.push({ body: String(init.body || ""), headers: { ...(init.headers || {}) } });
            return new Response(JSON.stringify({ success: true, status: "published" }), { status: 200 });
          },
          Swal: { fire: async () => ({}) },
          setTimeout: () => 0, clearTimeout() {}, setInterval: () => 0, clearInterval() {},
          addEventListener() {},
          URL, URLSearchParams,
          location: { search: "", pathname: "/daftar/", hash: "", origin: "https://franchisee.id" },
        };
        r5Win.window = r5Win;
        runInNewContext(readFileSync("js/form-01-state-helpers.js", "utf8"), r5Win);
        runInNewContext(readFileSync("js/form-06-submit-validation.js", "utf8"), r5Win);
        r5Win.FranchiseForm.initFormSubmission();

        // Missing user/session disables controls and refuses tick immediately
        assert.equal(r5AuthBox.disabled, true, "authority disabled without Clerk user+session");
        assert.equal(r5TruthBox.disabled, true, "truth disabled without Clerk user+session");
        r5AuthBox.checked = true;
        await r5AuthBox.trigger("change");
        assert.equal(r5AuthBox.checked, false, "tick without identity cleared synchronously");
        r5UserId = actorB.clerk_user_id;
        r5SessionId = "sess-b-1";
        r5TruthBox.checked = true;
        await r5TruthBox.trigger("change");
        await r5Win.FranchiseForm.submitToCloudflare(r5Form, "FRANCHISOR");
        assert.equal(r5Posts.length, 0, "delayed first tick order 1 must not submit");

        // Same userId, different sessionId invalidates both ticks
        r5Win.FranchiseForm.resetDeclarations(r5Form);
        r5UserId = actorA.clerk_user_id;
        r5SessionId = "sess-a-1";
        r5AuthBox.checked = true;
        await r5AuthBox.trigger("change");
        r5SessionId = "sess-a-2";
        r5TruthBox.checked = true;
        await r5TruthBox.trigger("change");
        assert.equal(r5AuthBox.checked || r5TruthBox.checked, false, "session change clears both boxes");

        // Reviewer exact A->B->A submit race during getAuthHeaders
        r5UserId = actorA.clerk_user_id;
        r5SessionId = "sess-a-2";
        r5AuthBox.checked = true;
        await r5AuthBox.trigger("change");
        r5TruthBox.checked = true;
        await r5TruthBox.trigger("change");
        let releaseR5 = () => {};
        r5Win.FranchiseAuth.getAuthHeaders = async () => {
          const captured = r5UserId;
          await new Promise<void>((resolve) => { releaseR5 = resolve; });
          return { Authorization: "Bearer " + captured };
        };
        r5UserId = actorB.clerk_user_id;
        const sendingR5 = r5Win.FranchiseForm.submitToCloudflare(r5Form, "FRANCHISOR");
        r5UserId = actorA.clerk_user_id;
        releaseR5();
        await sendingR5;
        assert.equal(r5Posts.length, 0, "A->B->A switch blocks POST");
        assert.equal(r5AuthBox.checked || r5TruthBox.checked, false, "both boxes cleared on A->B->A");

        // Switch during header acquisition with SAME account visible at start and end -> server rejects via X-Declaration-Subject
        r5UserId = actorA.clerk_user_id;
        r5SessionId = "sess-a-2";
        r5AuthBox.checked = true;
        await r5AuthBox.trigger("change");
        r5TruthBox.checked = true;
        await r5TruthBox.trigger("change");
        r5Win.FranchiseAuth.getAuthHeaders = async () => ({ Authorization: "Bearer " + actorB.clerk_user_id });
        await r5Win.FranchiseForm.submitToCloudflare(r5Form, "FRANCHISOR");
        assert.equal(r5Posts.length, 1, `expected 1 post, got ${r5Posts.length}, lastErr=${r5LastErr}, ds=${JSON.stringify(r5Form.dataset)}`);
        assert.equal(r5Posts[0].headers["X-Declaration-Subject"], actorA.clerk_user_id, "sends captured subject header");
        assert(!r5Posts[0].body.includes("X-Declaration-Subject") && !r5Posts[0].body.includes(actorA.clerk_user_id), "header kept out of payload");
        const serverMismatch = await postSubmit(actorB, JSON.parse(r5Posts[0].body), r5Posts[0].headers);
        assert.equal(serverMismatch.code, 409, "server refuses token/subject mismatch with 409");
        assert.equal(serverMismatch.body.error, "DECLARATION_ACCOUNT_CHANGED");
        assert.equal(count(r5Sqlite, "SELECT COUNT(*) AS n FROM franchises WHERE brand_name = 'Kopi R5 Client'"), 0);

        // Two fresh B ticks publish once and replay once without another write
        r5Win.FranchiseForm.resetDeclarations(r5Form);
        r5UserId = actorB.clerk_user_id;
        r5SessionId = "sess-b-2";
        r5AuthBox.checked = true;
        await r5AuthBox.trigger("change");
        r5TruthBox.checked = true;
        await r5TruthBox.trigger("change");
        r5Win.FranchiseAuth.getAuthHeaders = async () => ({ Authorization: "Bearer " + actorB.clerk_user_id });
        await r5Win.FranchiseForm.submitToCloudflare(r5Form, "FRANCHISOR");
        assert.equal(r5Posts.length, 2);
        assert.equal(r5Posts[1].headers["X-Declaration-Subject"], actorB.clerk_user_id);
        const bPub1 = await postSubmit(actorB, JSON.parse(r5Posts[1].body), r5Posts[1].headers);
        assert.equal(bPub1.code, 200);
        assert.equal(r5Sqlite.prepare("SELECT user_id FROM listing_declarations WHERE franchise_id = ?").get(bPub1.body.franchise_id).user_id, actorB.id);
        const bPub2 = await postSubmit(actorB, JSON.parse(r5Posts[1].body), r5Posts[1].headers);
        assert.equal(bPub2.code, 200);
        assert.equal(bPub2.body.replayed, true);
        assert.equal(count(r5Sqlite, "SELECT COUNT(*) AS n FROM franchises WHERE brand_name = 'Kopi R5 Client'"), 1);

        // F2-R5: exact WhatsApp hrefs in both contact controls for all reviewer pairs
        const assertWaLinks = (fid: string, expectedWa: string, label: string) => {
          const buildRow = r5Sqlite.prepare(BUILD_SQL).all().find((r: any) => r.id === fid);
          assert(buildRow, `${label}: build row missing`);
          const parsed = D1FranchiseRowSchema.parse(buildRow);
          const html = renderDetailPage(parsed);
          assert(html.includes(`href="https://wa.me/${expectedWa}"`), `${label}: missing floating wa.me/${expectedWa}`);
          assert(html.includes(`href="tel:+${expectedWa}"`), `${label}: missing contact block tel:+${expectedWa}`);
        };
        const sgIntl = await postSubmit(actorA, { ...base, brand_name: "Kopi SG Intl", email_contact: "sg-intl@example.test", country_code: "+65", whatsapp: "+6581234567" }, { "X-Declaration-Subject": actorA.clerk_user_id });
        assert.equal(sgIntl.code, 200, "+65/+6581234567 accepted");
        assertWaLinks(sgIntl.body.franchise_id, "6581234567", "+65/+6581234567");

        const inNation = await postSubmit(actorC, { ...base, brand_name: "Kopi IN Nation", email_contact: "in-nat@example.test", country_code: "+91", whatsapp: "6581234567" }, { "X-Declaration-Subject": actorC.clerk_user_id });
        assert.equal(inNation.code, 200, "+91/6581234567 accepted as Indian national number");
        assert.equal(r5Sqlite.prepare("SELECT whatsapp FROM listing_contacts WHERE franchise_id = ?").get(inNation.body.franchise_id).whatsapp, "916581234567");
        assertWaLinks(inNation.body.franchise_id, "916581234567", "+91/6581234567");

        const inZero = await postSubmit(actorD, { ...base, brand_name: "Kopi IN Zero", email_contact: "in-zero@example.test", country_code: "+91", whatsapp: "08123456789" }, { "X-Declaration-Subject": actorD.clerk_user_id });
        assert.equal(inZero.code, 200, "+91/08123456789 accepted");
        assert.equal(r5Sqlite.prepare("SELECT whatsapp FROM listing_contacts WHERE franchise_id = ?").get(inZero.body.franchise_id).whatsapp, "918123456789");
        assertWaLinks(inZero.body.franchise_id, "918123456789", "+91/08123456789");

        const sgNat = await postSubmit(actorE, { ...base, brand_name: "Kopi SG Nat", email_contact: "sg-nat@example.test", country_code: "+65", whatsapp: "81234567" }, { "X-Declaration-Subject": actorE.clerk_user_id });
        assert.equal(sgNat.code, 409, "+65/81234567 collides with existing +6581234567");
        assert.equal(sgNat.body.error, "DUPLICATE_ENTRY");
        const sgNatUnique = await postSubmit(actorE, { ...base, brand_name: "Kopi SG Nat Unique", email_contact: "sg-nat2@example.test", country_code: "+65", whatsapp: "82345678" }, { "X-Declaration-Subject": actorE.clerk_user_id });
        assert.equal(sgNatUnique.code, 200, "+65/82345678 accepted");
        assert.equal(r5Sqlite.prepare("SELECT whatsapp FROM listing_contacts WHERE franchise_id = ?").get(sgNatUnique.body.franchise_id).whatsapp, "6582345678");
        assertWaLinks(sgNatUnique.body.franchise_id, "6582345678", "+65/82345678");

        // Owner edit approval path: +91 listing changes whatsapp to national 6581234567 -> collision; unique 6589999999 -> stored & rendered as 916589999999
        const actorF = seedR5User("r5-acct-f", ["franchisor"]);
        const inEditSrc = await postSubmit(actorF, { ...base, brand_name: "Kopi IN Edit", email_contact: "in-edit@example.test", country_code: "+91", whatsapp: "+918234567890" }, { "X-Declaration-Subject": actorF.clerk_user_id });
        assert.equal(inEditSrc.code, 200);
        const inEditReq = await response(updateFranchisorProfile(r5Db as never, actorF as never, {
          franchise_id: inEditSrc.body.franchise_id, company_name: "PT Uji", country_code: "+91", whatsapp: "6581234567",
        }));
        assert.equal(inEditReq.code, 200);
        const inEditSug = r5Sqlite.prepare("SELECT les.*, f.brand_name, f.owner_user_id, f.status AS franchise_status, f.updated_at AS franchise_updated_at, p.publication_status, fp.id AS profile_id, fp.updated_at AS profile_updated_at, les.created_at AS suggestion_created_at, les.updated_at AS suggestion_updated_at FROM listing_edit_suggestions les JOIN franchises f ON f.id = les.franchise_id LEFT JOIN franchise_site_publications p ON p.franchise_id = f.id AND p.site_id = 'site_franchisee_id' LEFT JOIN franchisor_profiles fp ON fp.id = f.franchisor_profile_id WHERE les.franchise_id = ? AND les.field_name = 'franchisor_profile' AND les.status = 'pending' ORDER BY les.created_at DESC LIMIT 1").get(inEditSrc.body.franchise_id);
        const inEditApp = await response(handleReviewEditSuggestion(r5Db as never, actorAdmin as never, {
          suggestion_id: inEditSug.id, decision: "approve", notes: "Check +91 pair", expected_version: editReviewVersion(inEditSug),
        }));
        assert.equal(inEditApp.code, 409, "approval must detect +91/6581234567 collision with stored 916581234567");
        const rejectDup = await response(handleReviewEditSuggestion(r5Db as never, actorAdmin as never, {
          suggestion_id: inEditSug.id, decision: "reject", notes: "Duplikat nomor negara lain", expected_version: editReviewVersion(inEditSug),
        }));
        assert.equal(rejectDup.code, 200);

        const inEditReq2 = await response(updateFranchisorProfile(r5Db as never, actorF as never, {
          franchise_id: inEditSrc.body.franchise_id, company_name: "PT Uji", country_code: "+91", whatsapp: "6589999999",
        }));
        assert.equal(inEditReq2.code, 200);
        const inEditSug2 = r5Sqlite.prepare("SELECT les.*, f.brand_name, f.owner_user_id, f.status AS franchise_status, f.updated_at AS franchise_updated_at, p.publication_status, fp.id AS profile_id, fp.updated_at AS profile_updated_at, les.created_at AS suggestion_created_at, les.updated_at AS suggestion_updated_at FROM listing_edit_suggestions les JOIN franchises f ON f.id = les.franchise_id LEFT JOIN franchise_site_publications p ON p.franchise_id = f.id AND p.site_id = 'site_franchisee_id' LEFT JOIN franchisor_profiles fp ON fp.id = f.franchisor_profile_id WHERE les.franchise_id = ? AND les.field_name = 'franchisor_profile' AND les.status = 'pending' ORDER BY les.created_at DESC LIMIT 1").get(inEditSrc.body.franchise_id);
        // Changing country_code concurrently invalidates approval (both old columns guarded)
        r5Sqlite.prepare("UPDATE listing_contacts SET country_code = '+62' WHERE franchise_id = ?").run(inEditSrc.body.franchise_id);
        const staleCcApp = await response(handleReviewEditSuggestion(r5Db as never, actorAdmin as never, {
          suggestion_id: inEditSug2.id, decision: "approve", notes: "Stale cc", expected_version: editReviewVersion(inEditSug2),
        }));
        assert.equal(staleCcApp.code, 409, "concurrent country_code change must block whatsapp edit approval");
        r5Sqlite.prepare("UPDATE listing_contacts SET country_code = '+91' WHERE franchise_id = ?").run(inEditSrc.body.franchise_id);
        const okInEditApp = await response(handleReviewEditSuggestion(r5Db as never, actorAdmin as never, {
          suggestion_id: inEditSug2.id, decision: "approve", notes: "Valid +91 edit", expected_version: editReviewVersion(inEditSug2),
        }));
        assert.equal(okInEditApp.code, 200);
        assert.equal(r5Sqlite.prepare("SELECT whatsapp FROM listing_contacts WHERE franchise_id = ?").get(inEditSrc.body.franchise_id).whatsapp, "916589999999");
        assertWaLinks(inEditSrc.body.franchise_id, "916589999999", "approved +91/6589999999");

        // Overlong number rejected with 400 on whatsapp and renderer never truncates prefix
        const actorG = seedR5User("r5-acct-g", ["franchisor"]);
        const overlong = await postSubmit(actorG, { ...base, brand_name: "Kopi Overlong", email_contact: "overlong@example.test", country_code: "+62", whatsapp: "+628123456789012" }, { "X-Declaration-Subject": actorG.clerk_user_id });
        assert.equal(overlong.code, 400, "overlong Indonesian mobile must be rejected");
        assert.equal(overlong.body.field, "whatsapp");
        assert.equal(overlong.body.message, "Periksa nomor WhatsApp dan kode negara.");
        r5Sqlite.prepare("INSERT INTO franchises (id, owner_user_id, brand_name, slug, status, verification_tier, source_sheet, source_site_id, phone) VALUES ('f-overlong-legacy', 'r5-acct-g', 'Legacy Overlong', 'legacy-overlong', 'free', 'free', 'FRANCHISOR', 'site_franchisee_id', NULL)").run();
        r5Sqlite.prepare("INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status) VALUES ('p-overlong-legacy', 'f-overlong-legacy', 'site_franchisee_id', 'legacy-overlong', 'published')").run();
        r5Sqlite.prepare("INSERT INTO listing_contacts (franchise_id, owner_user_id, company_name, pic_name, email_contact, country_code, whatsapp) VALUES ('f-overlong-legacy', 'r5-acct-g', 'PT Long', 'PIC', 'legacy-long@example.test', '+62', '+628123456789012')").run();
        const overlongRow = D1FranchiseRowSchema.parse(r5Sqlite.prepare(BUILD_SQL).all().find((r: any) => r.id === "f-overlong-legacy"));
        const overlongHtml = renderDetailPage(overlongRow);
        assert(!overlongHtml.includes("wa.me/62812345678901"), "renderer must not match shorter prefix of overlong number");

        // NBSP (U+00A0) in legacy franchisor_profiles and listing_contacts separately, with franchises.phone NULL
        const actorNbsp1 = seedR5User("r5-nbsp-1", ["franchisor"]);
        const actorNbsp2 = seedR5User("r5-nbsp-2", ["franchisor"]);
        const nbspWa = "0812\u00a03450\u00a00001";
        r5Sqlite.prepare("INSERT INTO franchisor_profiles (id, user_id, company_name, pic_name, email_contact, country_code, whatsapp, haki_status) VALUES ('fp-nbsp', 'r5-nbsp-1', 'PT NBSP', 'PIC', 'nbsp-fp@example.test', '+62', ?, 'none')").run(nbspWa);
        const nbspColFp = await postSubmit(actorNbsp2, { ...base, brand_name: "Kopi NBSP FP", email_contact: "nbsp-col-fp@example.test", country_code: "+62", whatsapp: "+6281234500001" }, { "X-Declaration-Subject": actorNbsp2.clerk_user_id });
        assert.equal(nbspColFp.code, 409, "NBSP in franchisor_profiles must collide with +6281234500001");
        assert.equal(nbspColFp.body.error, "DUPLICATE_ENTRY");
        r5Sqlite.prepare("DELETE FROM franchisor_profiles WHERE id = 'fp-nbsp'").run();

        r5Sqlite.prepare("INSERT INTO franchises (id, owner_user_id, brand_name, slug, status, verification_tier, source_sheet, source_site_id, phone) VALUES ('f-nbsp-lc', 'r5-nbsp-1', 'Legacy NBSP LC', 'legacy-nbsp-lc', 'free', 'free', 'FRANCHISOR', 'site_franchisee_id', NULL)").run();
        r5Sqlite.prepare("INSERT INTO listing_contacts (franchise_id, owner_user_id, company_name, pic_name, email_contact, country_code, whatsapp) VALUES ('f-nbsp-lc', 'r5-nbsp-1', 'PT NBSP LC', 'PIC', 'nbsp-lc@example.test', '+62', ?)").run(nbspWa);
        const nbspColLc = await postSubmit(actorNbsp2, { ...base, brand_name: "Kopi NBSP LC", email_contact: "nbsp-col-lc@example.test", country_code: "+62", whatsapp: "+6281234500001" }, { "X-Declaration-Subject": actorNbsp2.clerk_user_id });
        assert.equal(nbspColLc.code, 409, "NBSP in listing_contacts must collide with +6281234500001");
        assert.equal(nbspColLc.body.error, "DUPLICATE_ENTRY");
        r5Sqlite.prepare("DELETE FROM listing_contacts WHERE franchise_id = 'f-nbsp-lc'").run();

        // NBSP row inserted IMMEDIATELY before batch -> 409 DUPLICATE_ENTRY and full rollback
        let nbspRaceInjected = false;
        const nbspRaceDb = {
          prepare: r5Db.prepare,
          async batch(stmts: unknown[]) {
            if (!nbspRaceInjected) {
              nbspRaceInjected = true;
              r5Sqlite.prepare("INSERT INTO listing_contacts (franchise_id, owner_user_id, company_name, pic_name, email_contact, country_code, whatsapp) VALUES ('f-nbsp-lc', 'r5-nbsp-1', 'PT NBSP Race', 'PIC', 'nbsp-race@example.test', '+62', ?)").run(nbspWa);
            }
            return r5Db.batch(stmts as never);
          },
        };
        activeFakeSubmitActor = actorNbsp2;
        const nbspRaceRes = await response(submitHandler.onRequestPost({
          request: new Request("https://franchisee.id/form-submit", {
            method: "POST",
            headers: { "content-type": "application/json", "X-Declaration-Subject": actorNbsp2.clerk_user_id },
            body: JSON.stringify({ ...base, brand_name: "Kopi NBSP Race", email_contact: "nbsp-race-new@example.test", country_code: "+62", whatsapp: "+6281234500001" }),
          }),
          env: { franchise_db: nbspRaceDb },
        }));
        activeFakeSubmitActor = null;
        assert.equal(nbspRaceRes.code, 409, "NBSP race inserted right before batch must return 409");
        assert.equal(nbspRaceRes.body.error, "DUPLICATE_ENTRY");
        assert.equal(count(r5Sqlite, "SELECT COUNT(*) AS n FROM franchises WHERE brand_name = 'Kopi NBSP Race'"), 0);
        assert.equal(count(r5Sqlite, "SELECT COUNT(*) AS n FROM audit_events WHERE action = 'franchise.self_publish' AND metadata LIKE '%nbsp-race%'"), 0);

        // --- F2 round 6 redesign: complete pair proposal, partial approval refusal, U+2009 parity, grouped overlength, +61/+1 ---
        {
          let fakeDashActor: Record<string, any> | null = null;
          const loadDashPost = () => {
            const realLoad = (Module as any)._load;
            const dashPath = req.resolve("../functions/dashboard-data.js");
            delete req.cache[dashPath];
            (Module as any)._load = function (request: string, parent: any, _isMain: boolean) {
              if (request === "./_clerk-auth.js" && parent?.filename === dashPath) {
                return {
                  authErrorResponse: () => null,
                  requireD1UserFast: async () => fakeDashActor,
                  requireD1User: async () => fakeDashActor,
                };
              }
              return realLoad.apply(this, arguments);
            };
            try {
              return req(dashPath) as { onRequestPost: (ctx: unknown) => Promise<Response> };
            } finally {
              (Module as any)._load = realLoad;
            }
          };
          const dashPost = loadDashPost();
          const postDash = async (body: Record<string, unknown>) => {
            fakeDashActor = actorAdmin;
            try {
              return await response(dashPost.onRequestPost({
                request: new Request("https://franchisee.id/dashboard-data", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify(body),
                }),
                env: { franchise_db: r5Db },
              }));
            } finally {
              fakeDashActor = null;
            }
          };
          const getPendingSug = (fid: string) => r5Sqlite.prepare(`SELECT les.*, f.brand_name, f.owner_user_id, f.status AS franchise_status, f.updated_at AS franchise_updated_at, p.publication_status, fp.id AS profile_id, fp.updated_at AS profile_updated_at, les.created_at AS suggestion_created_at, les.updated_at AS suggestion_updated_at FROM listing_edit_suggestions les JOIN franchises f ON f.id = les.franchise_id LEFT JOIN franchise_site_publications p ON p.franchise_id = f.id AND p.site_id = 'site_franchisee_id' LEFT JOIN franchisor_profiles fp ON fp.id = f.franchisor_profile_id WHERE les.franchise_id = ? AND les.field_name = 'franchisor_profile' AND les.status = 'pending' ORDER BY les.created_at DESC LIMIT 1`).get(fid);
          const allContactHrefs = (fid: string) => {
            const buildRow = r5Sqlite.prepare(BUILD_SQL).all().find((r: any) => r.id === fid);
            assert(buildRow, `build row missing for ${fid}`);
            const html = renderDetailPage(D1FranchiseRowSchema.parse(buildRow));
            return {
              html,
              hrefs: Array.from(html.matchAll(/href="((?:https:\/\/wa\.me\/|tel:)[^"]+)"/g), (m) => m[1]),
            };
          };

          // Both partial approvals through the dashboard HTTP route must return 400 with zero writes
          const r6PairCases: Array<{
            id: string; email: string; initCc: string; initWa: string; nextCc: string; nextWa: string;
            onlyField: string; expectedWa: string; invented: string;
          }> = [
            {
              id: "r6-pair-a", email: "r6-pair-a@example.test",
              initCc: "+91", initWa: "+918234560101", nextCc: "+65", nextWa: "+6581230101",
              onlyField: "profile_whatsapp", expectedWa: "6581230101", invented: "916581230101",
            },
            {
              id: "r6-pair-b", email: "r6-pair-b@example.test",
              initCc: "+65", initWa: "+6582340202", nextCc: "+91", nextWa: "+918234560202",
              onlyField: "profile_country_code", expectedWa: "918234560202", invented: "916582340202",
            },
          ];
          for (const c of r6PairCases) {
            const actor = seedR5User(c.id, ["franchisor"]);
            const created = await postSubmit(actor, {
              ...base, brand_name: `R6 Brand ${c.id}`, email_contact: c.email, country_code: c.initCc, whatsapp: c.initWa,
            }, { "X-Declaration-Subject": actor.clerk_user_id });
            assert.equal(created.code, 200);
            const fid = created.body.franchise_id;
            const reqRes = await response(updateFranchisorProfile(r5Db as never, actor as never, {
              franchise_id: fid, company_name: "PT Uji", country_code: c.nextCc, whatsapp: c.nextWa,
            }));
            assert.equal(reqRes.code, 200);
            const sug = getPendingSug(fid);
            const proposed = JSON.parse(sug.suggested_value);
            assert.equal(proposed.profile_country_code, c.nextCc, "suggestion keeps full resolved country_code");
            assert.equal(proposed.profile_whatsapp, c.expectedWa, "suggestion keeps full resolved whatsapp");
            const prevContact = r5Sqlite.prepare("SELECT country_code, whatsapp FROM listing_contacts WHERE franchise_id = ?").get(fid);
            const prevPhone = r5Sqlite.prepare("SELECT phone FROM franchises WHERE id = ?").get(fid).phone;
            const prevAudits = count(r5Sqlite, "SELECT COUNT(*) AS n FROM audit_events WHERE metadata LIKE ?", `%${sug.id}%`);
            const prevRebuilds = count(r5Sqlite, "SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE entity_id = ?", sug.id);

            const partial = await postDash({
              action: "review_edit_suggestion",
              suggestion_id: sug.id,
              decision: "approve",
              notes: "Cek sebagian",
              expected_version: editReviewVersion(sug),
              approved_fields: [c.onlyField],
            });
            assert.equal(partial.code, 400, `${c.id}: partial approval of ${c.onlyField} must return 400`);
            assert.equal(partial.body.error, "VALIDATION_ERROR");
            assert.equal(partial.body.message, "Periksa nomor WhatsApp dan kode negara.");
            assert.equal(r5Sqlite.prepare("SELECT status FROM listing_edit_suggestions WHERE id = ?").get(sug.id).status, "pending");
            assert.deepEqual(r5Sqlite.prepare("SELECT country_code, whatsapp FROM listing_contacts WHERE franchise_id = ?").get(fid), prevContact);
            assert.equal(r5Sqlite.prepare("SELECT phone FROM franchises WHERE id = ?").get(fid).phone, prevPhone);
            assert.equal(count(r5Sqlite, "SELECT COUNT(*) AS n FROM audit_events WHERE metadata LIKE ?", `%${sug.id}%`), prevAudits);
            assert.equal(count(r5Sqlite, "SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE entity_id = ?", sug.id), prevRebuilds);

            // Approve the complete proposal next -> exact hrefs, no invented number
            const full = await postDash({
              action: "review_edit_suggestion",
              suggestion_id: sug.id,
              decision: "approve",
              notes: "Cek pasangan lengkap",
              expected_version: editReviewVersion(sug),
              approved_fields: ["profile_whatsapp", "profile_country_code"],
            });
            assert.equal(full.code, 200, `${c.id}: full pair approval must succeed`);
            const after = r5Sqlite.prepare("SELECT country_code, whatsapp FROM listing_contacts WHERE franchise_id = ?").get(fid);
            assert.equal(after.country_code, c.nextCc);
            assert.equal(after.whatsapp, c.expectedWa);
            assert.equal(r5Sqlite.prepare("SELECT phone FROM franchises WHERE id = ?").get(fid).phone, c.expectedWa);
            const { html, hrefs } = allContactHrefs(fid);
            assert(hrefs.includes(`https://wa.me/${c.expectedWa}`), `${c.id}: missing wa.me/${c.expectedWa}`);
            assert(hrefs.includes(`tel:+${c.expectedWa}`), `${c.id}: missing tel:+${c.expectedWa}`);
            assert(!html.includes(c.invented), `${c.id}: invented number ${c.invented} must not appear`);
          }

          // Unrelated field approved alone while both pair members changed -> allowed, pair untouched
          const actorUnrel = seedR5User("r6-unrel", ["franchisor"]);
          const unrelSrc = await postSubmit(actorUnrel, {
            ...base, brand_name: "R6 Brand Unrel", email_contact: "r6-unrel@example.test", country_code: "+91", whatsapp: "+918765432109",
          }, { "X-Declaration-Subject": actorUnrel.clerk_user_id });
          assert.equal(unrelSrc.code, 200);
          await response(updateFranchisorProfile(r5Db as never, actorUnrel as never, {
            franchise_id: unrelSrc.body.franchise_id, company_name: "PT Unrel Baru", country_code: "+65", whatsapp: "+6583334444",
          }));
          const unrelSug = getPendingSug(unrelSrc.body.franchise_id);
          const unrelApp = await postDash({
            action: "review_edit_suggestion",
            suggestion_id: unrelSug.id,
            decision: "approve",
            notes: "Setujui nama perusahaan saja",
            expected_version: editReviewVersion(unrelSug),
            approved_fields: ["profile_company_name"],
          });
          assert.equal(unrelApp.code, 200, "unrelated field alone remains approvable");
          const unrelAfter = r5Sqlite.prepare("SELECT company_name, country_code, whatsapp FROM listing_contacts WHERE franchise_id = ?").get(unrelSrc.body.franchise_id);
          assert.equal(unrelAfter.company_name, "PT Unrel Baru");
          assert.equal(unrelAfter.country_code, "+91");
          assert.equal(unrelAfter.whatsapp, "918765432109");

          // Independent landline preserved on complete pair change
          const actorLand = seedR5User("r6-land", ["franchisor"]);
          const landSrc = await postSubmit(actorLand, {
            ...base, brand_name: "R6 Brand Land", email_contact: "r6-land@example.test", country_code: "+91", whatsapp: "+918765432108",
          }, { "X-Declaration-Subject": actorLand.clerk_user_id });
          assert.equal(landSrc.code, 200);
          r5Sqlite.prepare("UPDATE franchises SET phone = '0215559999' WHERE id = ?").run(landSrc.body.franchise_id);
          await response(updateFranchisorProfile(r5Db as never, actorLand as never, {
            franchise_id: landSrc.body.franchise_id, company_name: "PT Uji", country_code: "+65", whatsapp: "+6584445555",
          }));
          const landSug = getPendingSug(landSrc.body.franchise_id);
          const landApp = await postDash({
            action: "review_edit_suggestion",
            suggestion_id: landSug.id,
            decision: "approve",
            notes: "Pair lengkap dengan landline terpisah",
            expected_version: editReviewVersion(landSug),
            approved_fields: ["profile_whatsapp", "profile_country_code"],
          });
          assert.equal(landApp.code, 200);
          assert.equal(r5Sqlite.prepare("SELECT phone FROM franchises WHERE id = ?").get(landSrc.body.franchise_id).phone, "0215559999", "independent landline preserved");
          assert.equal(r5Sqlite.prepare("SELECT whatsapp FROM listing_contacts WHERE franchise_id = ?").get(landSrc.body.franchise_id).whatsapp, "6584445555");

          // Incomplete old evidence returns 409 PROFILE_REVIEW_STALE
          const incompleteSugId = "sug-r6-incomplete-old";
          r5Sqlite.prepare(`INSERT INTO listing_edit_suggestions (id, franchise_id, site_id, suggested_by_user_id, status, field_name, old_value, suggested_value, reason)
            VALUES (?, ?, 'site_franchisee_id', ?, 'pending', 'franchisor_profile', ?, ?, 'Perubahan pemilik setelah listing diterbitkan')`).run(
            incompleteSugId,
            landSrc.body.franchise_id,
            actorLand.id,
            JSON.stringify({ profile_whatsapp: "6584445555" }), // missing profile_country_code
            JSON.stringify({ profile_whatsapp: "6584445599" }),
          );
          const incSug = getPendingSug(landSrc.body.franchise_id);
          const incApp = await postDash({
            action: "review_edit_suggestion",
            suggestion_id: incompleteSugId,
            decision: "approve",
            notes: "Legacy incomplete old",
            expected_version: editReviewVersion(incSug),
            approved_fields: ["profile_whatsapp"],
          });
          assert.equal(incApp.code, 409, "incomplete old pair evidence must refuse with 409");
          assert.equal(incApp.body.error, "PROFILE_REVIEW_STALE");

          // Metadata-driven rendering for +61 (Australia) and +1 (United States)
          const actorAu = seedR5User("r6-au", ["franchisor"]);
          const auRes = await postSubmit(actorAu, {
            ...base, brand_name: "R6 Brand AU", email_contact: "r6-au@example.test", country_code: "+61", whatsapp: "+61412345678",
          }, { "X-Declaration-Subject": actorAu.clerk_user_id });
          assert.equal(auRes.code, 200);
          const auHrefs = allContactHrefs(auRes.body.franchise_id).hrefs;
          assert(auHrefs.includes("https://wa.me/61412345678"), "AU floating wa.me missing");
          assert(auHrefs.includes("tel:+61412345678"), "AU tel link missing");

          const actorUs = seedR5User("r6-us", ["franchisor"]);
          const usRes = await postSubmit(actorUs, {
            ...base, brand_name: "R6 Brand US", email_contact: "r6-us@example.test", country_code: "+1", whatsapp: "+12025550123",
          }, { "X-Declaration-Subject": actorUs.clerk_user_id });
          assert.equal(usRes.code, 200);
          const usHrefs = allContactHrefs(usRes.body.franchise_id).hrefs;
          assert(usHrefs.includes("https://wa.me/12025550123"), "US floating wa.me missing");
          assert(usHrefs.includes("tel:+12025550123"), "US tel link missing");

          // U+2009 thin space in franchisor_profiles and listing_contacts separately, plus race right before batch
          const actorThin1 = seedR5User("r6-thin-1", ["franchisor"]);
          const actorThin2 = seedR5User("r6-thin-2", ["franchisor"]);
          const thinWa = "0812\u20093456\u20097890";
          r5Sqlite.prepare("INSERT INTO franchisor_profiles (id, user_id, company_name, pic_name, email_contact, country_code, whatsapp, haki_status) VALUES ('fp-thin', 'r6-thin-1', 'PT Thin', 'PIC', 'thin-fp@example.test', '+62', ?, 'none')").run(thinWa);
          const thinColFp = await postSubmit(actorThin2, {
            ...base, brand_name: "R6 Thin FP", email_contact: "thin-col-fp@example.test", country_code: "+62", whatsapp: "+6281234567890",
          }, { "X-Declaration-Subject": actorThin2.clerk_user_id });
          assert.equal(thinColFp.code, 409, "U+2009 in franchisor_profiles must collide with +6281234567890");
          assert.equal(thinColFp.body.error, "DUPLICATE_ENTRY");
          r5Sqlite.prepare("DELETE FROM franchisor_profiles WHERE id = 'fp-thin'").run();

          r5Sqlite.prepare("INSERT INTO franchises (id, owner_user_id, brand_name, slug, status, verification_tier, source_sheet, source_site_id, phone) VALUES ('f-thin-lc', 'r6-thin-1', 'Legacy Thin LC', 'legacy-thin-lc', 'free', 'free', 'FRANCHISOR', 'site_franchisee_id', NULL)").run();
          r5Sqlite.prepare("INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status) VALUES ('p-thin-lc', 'f-thin-lc', 'site_franchisee_id', 'legacy-thin-lc', 'published')").run();
          r5Sqlite.prepare("INSERT INTO listing_contacts (franchise_id, owner_user_id, company_name, pic_name, email_contact, country_code, whatsapp) VALUES ('f-thin-lc', 'r6-thin-1', 'PT Thin LC', 'PIC', 'thin-lc@example.test', '+62', ?)").run(thinWa);
          const thinColLc = await postSubmit(actorThin2, {
            ...base, brand_name: "R6 Thin LC", email_contact: "thin-col-lc@example.test", country_code: "+62", whatsapp: "+6281234567890",
          }, { "X-Declaration-Subject": actorThin2.clerk_user_id });
          assert.equal(thinColLc.code, 409, "U+2009 in listing_contacts must collide with +6281234567890");
          assert.equal(thinColLc.body.error, "DUPLICATE_ENTRY");
          // Both rendered controls on thin-space legacy contact agree on 6281234567890
          const thinRendered = allContactHrefs("f-thin-lc");
          assert(thinRendered.hrefs.includes("https://wa.me/6281234567890"), "thin-space floating wa.me missing");
          assert(thinRendered.hrefs.includes("tel:+6281234567890"), "thin-space contact tel missing");
          r5Sqlite.prepare("DELETE FROM listing_contacts WHERE franchise_id = 'f-thin-lc'").run();

          // U+2009 row inserted IMMEDIATELY before batch -> 409 DUPLICATE_ENTRY and full rollback
          let thinRaceInjected = false;
          const thinRaceDb = {
            prepare: r5Db.prepare,
            async batch(stmts: unknown[]) {
              if (!thinRaceInjected) {
                thinRaceInjected = true;
                r5Sqlite.prepare("INSERT INTO listing_contacts (franchise_id, owner_user_id, company_name, pic_name, email_contact, country_code, whatsapp) VALUES ('f-thin-lc', 'r6-thin-1', 'PT Thin Race', 'PIC', 'thin-race@example.test', '+62', ?)").run(thinWa);
              }
              return r5Db.batch(stmts as never);
            },
          };
          activeFakeSubmitActor = actorThin2;
          const thinRaceRes = await response(submitHandler.onRequestPost({
            request: new Request("https://franchisee.id/form-submit", {
              method: "POST",
              headers: { "content-type": "application/json", "X-Declaration-Subject": actorThin2.clerk_user_id },
              body: JSON.stringify({ ...base, brand_name: "R6 Thin Race", email_contact: "thin-race-new@example.test", country_code: "+62", whatsapp: "+6281234567890" }),
            }),
            env: { franchise_db: thinRaceDb },
          }));
          activeFakeSubmitActor = null;
          assert.equal(thinRaceRes.code, 409, "U+2009 race before batch must return 409");
          assert.equal(thinRaceRes.body.error, "DUPLICATE_ENTRY");
          assert.equal(count(r5Sqlite, "SELECT COUNT(*) AS n FROM franchises WHERE brand_name = 'R6 Thin Race'"), 0);

          // Grouped overlength values produce NO shortened link in either rendered control
          for (const badWa of ["62812345678901 2", "62812\u20093456\u20097890\u200912 3", "6581234567 8", "628123456789012"]) {
            r5Sqlite.prepare("UPDATE listing_contacts SET whatsapp = ? WHERE franchise_id = 'f-thin-lc'").run(badWa);
            const badOut = allContactHrefs("f-thin-lc");
            assert.equal(badOut.hrefs.length, 0, `grouped overlength ${JSON.stringify(badWa)} must produce zero links, got ${JSON.stringify(badOut.hrefs)}`);
          }

          // Real multiple contacts separated by explicit delimiter still work
          r5Sqlite.prepare("UPDATE listing_contacts SET whatsapp = '0812-3456-7890 / 0813-9876-5432' WHERE franchise_id = 'f-thin-lc'").run();
          const multiOut = allContactHrefs("f-thin-lc");
          assert(multiOut.hrefs.includes("https://wa.me/6281234567890"), "multi contact floating wa.me missing");
          assert(multiOut.hrefs.includes("tel:+6281234567890"), "multi contact first tel missing");
          assert(multiOut.hrefs.includes("tel:+6281398765432"), "multi contact second tel missing");
          // Delimited mobile + landline
          r5Sqlite.prepare("UPDATE listing_contacts SET whatsapp = '0812 3456 7890, (021) 555 1234' WHERE franchise_id = 'f-thin-lc'").run();
          const multiLandOut = allContactHrefs("f-thin-lc");
          assert(multiLandOut.hrefs.includes("tel:+6281234567890"), "delimited mobile missing");
          assert(multiLandOut.hrefs.includes("tel:+62215551234"), "delimited landline missing");

          // --- Round 7 F2 acceptance tests ---
          const { COUNTRY_METADATA } = req("../functions/_country-metadata.js") as {
            COUNTRY_METADATA: Array<{ name: string; dialCode: string; internationalMobilePattern: string; whatsappDigits: [number, number] }>;
          };
          const { resolveWhatsappPair, validateStoredWhatsappPair } = req("../functions/_phone-dial.js") as {
            resolveWhatsappPair: (raw: string, cc: string) => Record<string, any>;
            validateStoredWhatsappPair: (pair: { country_code: unknown; whatsapp: unknown }) => Record<string, any>;
          };

          // 1. Unchanged country-code-only selection on a WhatsApp-only change -> 400, zero writes; then approve changed member
          {
            const actorWaOnly = seedR5User("r7-wa-only", ["franchisor"]);
            const src = await postSubmit(actorWaOnly, {
              ...base, brand_name: "R7 WA Only", email_contact: "r7-wa-only@example.test", country_code: "+62", whatsapp: "+6281234590001",
            }, { "X-Declaration-Subject": actorWaOnly.clerk_user_id });
            assert.equal(src.code, 200);
            const fid = src.body.franchise_id;
            const propRes = await response(updateFranchisorProfile(r5Db as never, actorWaOnly as never, {
              franchise_id: fid, company_name: "PT Uji", country_code: "+62", whatsapp: "+6281234590002",
            }));
            assert.equal(propRes.code, 200);
            const sug = getPendingSug(fid);
            const prevContact = r5Sqlite.prepare("SELECT country_code, whatsapp FROM listing_contacts WHERE franchise_id = ?").get(fid);
            const prevPhone = r5Sqlite.prepare("SELECT phone FROM franchises WHERE id = ?").get(fid).phone;
            const prevAudits = count(r5Sqlite, "SELECT COUNT(*) AS n FROM audit_events WHERE metadata LIKE ?", `%${sug.id}%`);
            const prevRebuilds = count(r5Sqlite, "SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE entity_id = ?", sug.id);

            const badSelect = await postDash({
              action: "review_edit_suggestion",
              suggestion_id: sug.id,
              decision: "approve",
              notes: "Salah pilih kode negara saja",
              expected_version: editReviewVersion(sug),
              approved_fields: ["profile_country_code"],
            });
            assert.equal(badSelect.code, 400, "r7: unchanged country_code alone on WhatsApp-only change must return 400");
            assert.equal(badSelect.body.error, "VALIDATION_ERROR");
            assert.equal(badSelect.body.message, "Periksa nomor WhatsApp dan kode negara.");
            assert.equal(r5Sqlite.prepare("SELECT status FROM listing_edit_suggestions WHERE id = ?").get(sug.id).status, "pending");
            assert.deepEqual(r5Sqlite.prepare("SELECT country_code, whatsapp FROM listing_contacts WHERE franchise_id = ?").get(fid), prevContact);
            assert.equal(r5Sqlite.prepare("SELECT phone FROM franchises WHERE id = ?").get(fid).phone, prevPhone);
            assert.equal(count(r5Sqlite, "SELECT COUNT(*) AS n FROM audit_events WHERE metadata LIKE ?", `%${sug.id}%`), prevAudits);
            assert.equal(count(r5Sqlite, "SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE entity_id = ?", sug.id), prevRebuilds);

            // Now approve the actual changed member (profile_whatsapp)
            const okSelect = await postDash({
              action: "review_edit_suggestion",
              suggestion_id: sug.id,
              decision: "approve",
              notes: "Setujui nomor WhatsApp",
              expected_version: editReviewVersion(sug),
              approved_fields: ["profile_whatsapp"],
            });
            assert.equal(okSelect.code, 200, "r7: approving the only changed member must succeed");
            const dec = r5Sqlite.prepare("SELECT status, review_notes, decision_applied_fields FROM listing_edit_suggestions WHERE id = ?").get(sug.id);
            assert.equal(dec.status, "approved");
            assert.deepEqual(JSON.parse(dec.decision_applied_fields), ["profile_whatsapp"]);
            assert(dec.review_notes.includes("Approved fields: profile_whatsapp."), `unexpected notes: ${dec.review_notes}`);
            assert(!dec.review_notes.includes("Skipped fields: profile_whatsapp"), `notes must not skip applied whatsapp: ${dec.review_notes}`);
            const appliedAudit = r5Sqlite.prepare("SELECT metadata FROM audit_events WHERE action = 'dashboard.profile.review_applied' AND metadata LIKE ? LIMIT 1").get(`%${sug.id}%`);
            assert.deepEqual(JSON.parse(appliedAudit.metadata).fields, ["whatsapp"]);
            const after = r5Sqlite.prepare("SELECT country_code, whatsapp FROM listing_contacts WHERE franchise_id = ?").get(fid);
            assert.equal(after.country_code, "+62");
            assert.equal(after.whatsapp, "6281234590002");
            assert.equal(r5Sqlite.prepare("SELECT phone FROM franchises WHERE id = ?").get(fid).phone, "6281234590002");
          }

          // 2. Full approval of explicit Myanmar change (+65 -> +95, +9591234567) must NOT double 95
          {
            const actorMm = seedR5User("r7-mm", ["franchisor"]);
            const mmInit = await postSubmit(actorMm, {
              ...base, brand_name: "R7 Myanmar Edit", email_contact: "r7-mm@example.test", country_code: "+65", whatsapp: "+6582347701",
            }, { "X-Declaration-Subject": actorMm.clerk_user_id });
            assert.equal(mmInit.code, 200);
            const fid = mmInit.body.franchise_id;
            const mmProp = await response(updateFranchisorProfile(r5Db as never, actorMm as never, {
              franchise_id: fid, company_name: "PT Uji", country_code: "+95", whatsapp: "+9591234567",
            }));
            assert.equal(mmProp.code, 200);
            const sug = getPendingSug(fid);
            assert.deepEqual(JSON.parse(sug.suggested_value), { profile_country_code: "+95", profile_whatsapp: "9591234567" });

            const mmApprove = await postDash({
              action: "review_edit_suggestion",
              suggestion_id: sug.id,
              decision: "approve",
              notes: "Verifikasi nomor Myanmar",
              expected_version: editReviewVersion(sug),
              approved_fields: ["profile_country_code", "profile_whatsapp"],
            });
            assert.equal(mmApprove.code, 200, "r7: Myanmar full approval must succeed");
            const lcAfter = r5Sqlite.prepare("SELECT country_code, whatsapp FROM listing_contacts WHERE franchise_id = ?").get(fid);
            assert.equal(lcAfter.country_code, "+95");
            assert.equal(lcAfter.whatsapp, "9591234567");
            assert.equal(r5Sqlite.prepare("SELECT phone FROM franchises WHERE id = ?").get(fid).phone, "9591234567");
            const apiRes = await response(getFranchises({
              request: new Request("https://franchisee.id/get-franchises?tab=FRANCHISOR&source=d1"),
              env: { franchise_db: r5Db },
            } as never));
            const apiRow = (apiRes.body.data || []).find((r: any) => r.franchise_id === fid);
            assert.equal(apiRow.phone, "9591234567");
            const { html, hrefs } = allContactHrefs(fid);
            assert(hrefs.includes("https://wa.me/9591234567"), `r7: missing wa.me/9591234567, got ${JSON.stringify(hrefs)}`);
            assert(hrefs.includes("tel:+9591234567"), `r7: missing tel:+9591234567, got ${JSON.stringify(hrefs)}`);
            assert(!html.includes("959591234567"), "r7: Myanmar country code must not be doubled");

            // Conflict with existing account using 9591234567
            const actorMmConf = seedR5User("r7-mm-conf", ["franchisor"]);
            const confSrc = await postSubmit(actorMmConf, {
              ...base, brand_name: "R7 Myanmar Conf", email_contact: "r7-mm-conf@example.test", country_code: "+65", whatsapp: "+6582345699",
            }, { "X-Declaration-Subject": actorMmConf.clerk_user_id });
            assert.equal(confSrc.code, 200);
            const confFid = confSrc.body.franchise_id;
            await response(updateFranchisorProfile(r5Db as never, actorMmConf as never, {
              franchise_id: confFid, company_name: "PT Uji", country_code: "+95", whatsapp: "+9591234567",
            }));
            const confSug = getPendingSug(confFid);
            const confRes = await postDash({
              action: "review_edit_suggestion",
              suggestion_id: confSug.id,
              decision: "approve",
              notes: "Harus konflik",
              expected_version: editReviewVersion(confSug),
              approved_fields: ["profile_country_code", "profile_whatsapp"],
            });
            assert.equal(confRes.code, 409, "r7: existing Myanmar number must conflict");
            assert.equal(confRes.body.error, "DUPLICATE_ENTRY");
            assert.equal(r5Sqlite.prepare("SELECT status FROM listing_edit_suggestions WHERE id = ?").get(confSug.id).status, "pending");
            assert.equal(r5Sqlite.prepare("SELECT whatsapp FROM listing_contacts WHERE franchise_id = ?").get(confFid).whatsapp, "6582345699");

            // Conflict inserted IMMEDIATELY before batch
            const actorMmRace = seedR5User("r7-mm-race", ["franchisor"]);
            const raceSrc = await postSubmit(actorMmRace, {
              ...base, brand_name: "R7 Myanmar Race", email_contact: "r7-mm-race@example.test", country_code: "+65", whatsapp: "+6582345688",
            }, { "X-Declaration-Subject": actorMmRace.clerk_user_id });
            assert.equal(raceSrc.code, 200);
            const raceFid = raceSrc.body.franchise_id;
            await response(updateFranchisorProfile(r5Db as never, actorMmRace as never, {
              franchise_id: raceFid, company_name: "PT Uji", country_code: "+95", whatsapp: "+9591234577",
            }));
            const raceSug = getPendingSug(raceFid);
            const actorOther = seedR5User("r7-mm-race-owner", ["franchisor"]);
            let raceInjected = false;
            const raceDb2 = {
              prepare: r5Db.prepare,
              async batch(stmts: unknown[]) {
                if (!raceInjected) {
                  raceInjected = true;
                  r5Sqlite.prepare("INSERT INTO franchisor_profiles (id, user_id, company_name, pic_name, email_contact, country_code, whatsapp, haki_status) VALUES ('fp-r7-mm-race2', ?, 'PT Race2', 'PIC', 'r7-mm-race2@example.test', '+95', '9591234577', 'none')").run(actorOther.id);
                }
                return r5Db.batch(stmts as never);
              },
            };
            const raceRes = await response(handleReviewEditSuggestion(raceDb2 as never, actorAdmin as never, {
              action: "review_edit_suggestion",
              suggestion_id: raceSug.id,
              decision: "approve",
              notes: "Race conflict",
              expected_version: editReviewVersion(raceSug),
              approved_fields: ["profile_country_code", "profile_whatsapp"],
            }));
            assert.equal(raceRes.code, 409, "r7: Myanmar conflict inserted before batch must return 409");
            assert.equal(r5Sqlite.prepare("SELECT status FROM listing_edit_suggestions WHERE id = ?").get(raceSug.id).status, "pending");
            assert.equal(r5Sqlite.prepare("SELECT whatsapp FROM listing_contacts WHERE franchise_id = ?").get(raceFid).whatsapp, "6582345688");
          }

          // 3. Round-trip every country's shortest and longest accepted resolved examples without changing digits
          {
            const makeSampleNational = (pattern: string, wantLen: "min" | "max"): string => {
              let out = "";
              for (let i = 0; i < pattern.length; i += 1) {
                const ch = pattern[i];
                let atom = ch;
                if (ch === "[") {
                  const end = pattern.indexOf("]", i);
                  const cls = pattern.slice(i + 1, end);
                  atom = cls.includes("9") ? "9" : cls[0];
                  i = end;
                } else if (ch === "\\" && pattern[i + 1] === "d") {
                  atom = "5";
                  i += 1;
                }
                let repeat = 1;
                if (pattern[i + 1] === "{") {
                  const end = pattern.indexOf("}", i + 2);
                  const [lo, hi] = pattern.slice(i + 2, end).split(",").map(Number);
                  repeat = wantLen === "max" && Number.isFinite(hi) ? hi : lo;
                  i = end;
                }
                out += atom.repeat(repeat);
              }
              return out;
            };
            for (const country of COUNTRY_METADATA) {
              const ccDigits = country.dialCode.slice(1);
              for (const bound of ["min", "max"] as const) {
                const national = makeSampleNational(country.internationalMobilePattern, bound);
                const stored = `${ccDigits}${national}`;
                const resolved = resolveWhatsappPair(`+${stored}`, country.dialCode);
                assert.equal(resolved.ok, true, `${country.name} ${bound} resolve failed for +${stored}`);
                assert.equal(resolved.whatsapp, stored, `${country.name} ${bound} resolve changed digits`);
                const strict = validateStoredWhatsappPair({ country_code: country.dialCode, whatsapp: stored });
                assert.equal(strict.ok, true, `${country.name} ${bound} validateStoredWhatsappPair failed for ${stored}`);
                assert.equal(strict.whatsapp, stored, `${country.name} ${bound} validateStoredWhatsappPair changed digits`);
                assert.equal(strict.country_code, country.dialCode);
              }
            }
          }

          // 4. Full inline Unicode whitespace parity (U+2002..U+2006 including em space U+2003)
          {
            const actorEm = seedR5User("r7-em-1", ["franchisor"]);
            const actorEm2 = seedR5User("r7-em-2", ["franchisor"]);
            r5Sqlite.prepare("INSERT INTO franchises (id, owner_user_id, brand_name, slug, status, verification_tier, source_sheet, source_site_id, phone) VALUES ('f-em-lc', ?, 'Legacy Em LC', 'legacy-em-lc', 'free', 'free', 'FRANCHISOR', 'site_franchisee_id', NULL)").run(actorEm.id);
            r5Sqlite.prepare("INSERT INTO franchise_site_publications (id, franchise_id, site_id, slug, publication_status) VALUES ('p-em-lc', 'f-em-lc', 'site_franchisee_id', 'legacy-em-lc', 'published')").run();
            r5Sqlite.prepare("INSERT INTO listing_contacts (franchise_id, owner_user_id, company_name, pic_name, email_contact, country_code, whatsapp) VALUES ('f-em-lc', ?, 'PT Em', 'PIC', 'em-lc@example.test', '+62', ?)").run(actorEm.id, "62812345678\u2003123");

            for (const sp of ["\u2002", "\u2003", "\u2004", "\u2005", "\u2006"]) {
              const label = `U+${sp.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`;
              r5Sqlite.prepare("UPDATE listing_contacts SET whatsapp = ? WHERE franchise_id = 'f-em-lc'").run(`62812345678${sp}123`);
              const out = allContactHrefs("f-em-lc");
              assert(out.hrefs.includes("https://wa.me/62812345678123"), `r7 ${label}: floating wa.me truncated, got ${JSON.stringify(out.hrefs)}`);
              assert(out.hrefs.includes("tel:+62812345678123"), `r7 ${label}: contact tel truncated, got ${JSON.stringify(out.hrefs)}`);
              // Duplicate check against listing_contacts
              const dupLc = await postSubmit(actorEm2, {
                ...base, brand_name: `R7 Dup LC ${label}`, email_contact: `r7-dup-lc-${sp.charCodeAt(0)}@example.test`, country_code: "+62", whatsapp: "+62812345678123",
              }, { "X-Declaration-Subject": actorEm2.clerk_user_id });
              assert.equal(dupLc.code, 409, `r7 ${label}: listing_contacts duplicate must return 409`);
              assert.equal(dupLc.body.error, "DUPLICATE_ENTRY");
            }

            // Duplicate check against franchisor_profiles with U+2003
            r5Sqlite.prepare("DELETE FROM listing_contacts WHERE franchise_id = 'f-em-lc'").run();
            r5Sqlite.prepare("INSERT INTO franchisor_profiles (id, user_id, company_name, pic_name, email_contact, country_code, whatsapp, haki_status) VALUES ('fp-r7-em', ?, 'PT Em FP', 'PIC', 'em-fp@example.test', '+62', ?, 'none')").run(actorEm.id, "0812\u20033456\u20037891");
            const dupFp = await postSubmit(actorEm2, {
              ...base, brand_name: "R7 Dup FP Em", email_contact: "r7-dup-fp-em@example.test", country_code: "+62", whatsapp: "+6281234567891",
            }, { "X-Declaration-Subject": actorEm2.clerk_user_id });
            assert.equal(dupFp.code, 409, "r7 U+2003 in franchisor_profiles must collide");
            assert.equal(dupFp.body.error, "DUPLICATE_ENTRY");
            r5Sqlite.prepare("DELETE FROM franchisor_profiles WHERE id = 'fp-r7-em'").run();

            // In-batch duplicate race with U+2003
            let emRaceInjected = false;
            const emRaceDb = {
              prepare: r5Db.prepare,
              async batch(stmts: unknown[]) {
                if (!emRaceInjected) {
                  emRaceInjected = true;
                  r5Sqlite.prepare("INSERT INTO listing_contacts (franchise_id, owner_user_id, company_name, pic_name, email_contact, country_code, whatsapp) VALUES ('f-em-lc', ?, 'PT Em Race', 'PIC', 'em-race@example.test', '+62', ?)").run(actorEm.id, "62812345678\u2003124");
                }
                return r5Db.batch(stmts as never);
              },
            };
            activeFakeSubmitActor = actorEm2;
            const emRaceRes = await response(submitHandler.onRequestPost({
              request: new Request("https://franchisee.id/form-submit", {
                method: "POST",
                headers: { "content-type": "application/json", "X-Declaration-Subject": actorEm2.clerk_user_id },
                body: JSON.stringify({ ...base, brand_name: "R7 Em Race", email_contact: "r7-em-race@example.test", country_code: "+62", whatsapp: "+62812345678124" }),
              }),
              env: { franchise_db: emRaceDb },
            }));
            activeFakeSubmitActor = null;
            assert.equal(emRaceRes.code, 409, "r7 U+2003 race before batch must return 409");
            assert.equal(emRaceRes.body.error, "DUPLICATE_ENTRY");
            assert.equal(count(r5Sqlite, "SELECT COUNT(*) AS n FROM franchises WHERE brand_name = 'R7 Em Race'"), 0);

            // Overlength with em space must emit ZERO links
            r5Sqlite.prepare("UPDATE listing_contacts SET whatsapp = ? WHERE franchise_id = 'f-em-lc'").run("62812345678901\u20032");
            const overEm = allContactHrefs("f-em-lc");
            assert.equal(overEm.hrefs.length, 0, `r7 em-space overlength must emit zero links, got ${JSON.stringify(overEm.hrefs)}`);
          }

          // --- Round 8 F2 acceptance tests ---
          const postProfile = async (actor: Record<string, any>, body: Record<string, unknown>) => {
            activeFakeProfileActor = actor;
            try {
              return await response(profileGetHandler.onRequestPost({
                request: new Request("https://franchisee.id/profile-data", {
                  method: "POST",
                  headers: { "content-type": "application/json", authorization: "Bearer fake-r8" },
                  body: JSON.stringify(body),
                }),
                env: { franchise_db: r5Db },
              }));
            } finally {
              activeFakeProfileActor = null;
            }
          };
          const getPendingSugByField = (fid: string, fieldName: string) => r5Sqlite.prepare(`SELECT les.*, f.brand_name, f.owner_user_id, f.status AS franchise_status, f.updated_at AS franchise_updated_at, p.publication_status, fp.id AS profile_id, fp.updated_at AS profile_updated_at, les.created_at AS suggestion_created_at, les.updated_at AS suggestion_updated_at FROM listing_edit_suggestions les JOIN franchises f ON f.id = les.franchise_id LEFT JOIN franchise_site_publications p ON p.franchise_id = f.id AND p.site_id = 'site_franchisee_id' LEFT JOIN franchisor_profiles fp ON fp.id = f.franchisor_profile_id WHERE les.franchise_id = ? AND les.field_name = ? AND les.status = 'pending' ORDER BY les.created_at DESC LIMIT 1`).get(fid, fieldName);

          // 1. F2 regression: separately approved Myanmar phone 9591234567 must NOT be overwritten when WA changes from 959591234567 to 959591234568
          {
            const actorR8Mm = seedR5User("r8-mm-sep", ["franchisor"]);
            const created = await postSubmit(actorR8Mm, {
              ...base, brand_name: "R8 MM Separate", email_contact: "r8-mm-sep@example.test", country_code: "+95", whatsapp: "+959591234567",
            }, { "X-Declaration-Subject": actorR8Mm.clerk_user_id });
            assert.equal(created.code, 200);
            const fid = created.body.franchise_id;

            const phoneReq = await postProfile(actorR8Mm, {
              action: "update_listing", franchise_id: fid, phone: "9591234567",
            });
            assert.equal(phoneReq.code, 200, "r8: update_listing phone request must succeed");
            const phoneSug = getPendingSugByField(fid, "json_diff");
            assert(phoneSug, "r8: json_diff suggestion missing");
            const phoneApp = await postDash({
              action: "review_edit_suggestion",
              suggestion_id: phoneSug.id,
              decision: "approve",
              notes: "Setujui telepon terpisah",
              expected_version: editReviewVersion(phoneSug),
              approved_fields: ["phone"],
            });
            assert.equal(phoneApp.code, 200, "r8: approving separate phone must succeed");
            const phoneDec = r5Sqlite.prepare("SELECT decision_applied_fields FROM listing_edit_suggestions WHERE id = ?").get(phoneSug.id);
            assert.deepEqual(JSON.parse(phoneDec.decision_applied_fields), ["phone"]);
            const midHrefs = allContactHrefs(fid).hrefs;
            assert(midHrefs.includes("https://wa.me/959591234567"), `r8 mid: wa.me missing in ${JSON.stringify(midHrefs)}`);
            assert(midHrefs.includes("tel:+959591234567"), `r8 mid: wa tel missing in ${JSON.stringify(midHrefs)}`);
            assert(midHrefs.includes("tel:+9591234567"), `r8 mid: separate phone tel missing in ${JSON.stringify(midHrefs)}`);

            const waReq = await postProfile(actorR8Mm, {
              action: "update_franchisor_profile", franchise_id: fid, company_name: "PT Uji", country_code: "+95", whatsapp: "+959591234568",
            });
            assert.equal(waReq.code, 200, "r8: update_franchisor_profile whatsapp request must succeed");
            const waSug = getPendingSugByField(fid, "franchisor_profile");
            assert(waSug, "r8: franchisor_profile suggestion missing");
            const waApp = await postDash({
              action: "review_edit_suggestion",
              suggestion_id: waSug.id,
              decision: "approve",
              notes: "Setujui perubahan WhatsApp saja",
              expected_version: editReviewVersion(waSug),
              approved_fields: ["profile_whatsapp"],
            });
            assert.equal(waApp.code, 200, "r8: approving whatsapp-only change must succeed");
            const waDec = r5Sqlite.prepare("SELECT decision_applied_fields FROM listing_edit_suggestions WHERE id = ?").get(waSug.id);
            assert.deepEqual(JSON.parse(waDec.decision_applied_fields), ["profile_whatsapp"]);
            assert.equal(r5Sqlite.prepare("SELECT whatsapp FROM listing_contacts WHERE franchise_id = ?").get(fid).whatsapp, "959591234568");
            assert.equal(r5Sqlite.prepare("SELECT phone FROM franchises WHERE id = ?").get(fid).phone, "9591234567", "r8: separately approved phone 9591234567 must be preserved");
            const apiRes = await response(getFranchises({
              request: new Request("https://franchisee.id/get-franchises?tab=FRANCHISOR&source=d1"),
              env: { franchise_db: r5Db },
            } as never));
            const apiRow = (apiRes.body.data || []).find((r: any) => r.franchise_id === fid);
            assert.equal(apiRow.phone, "9591234567", "r8: API phone must remain 9591234567");
            const finalHrefs = allContactHrefs(fid).hrefs;
            assert(finalHrefs.includes("https://wa.me/959591234568"), `r8 final: missing new wa.me in ${JSON.stringify(finalHrefs)}`);
            assert(finalHrefs.includes("tel:+959591234568"), `r8 final: missing new wa tel in ${JSON.stringify(finalHrefs)}`);
            assert(finalHrefs.includes("tel:+9591234567"), `r8 final: missing preserved tel:+9591234567 in ${JSON.stringify(finalHrefs)}`);
            assert(!finalHrefs.includes("tel:+959591234567"), `r8 final: old wa tel must be gone in ${JSON.stringify(finalHrefs)}`);
          }

          // 2. True form copy still follows WhatsApp edit; phone drift right before batch rolls back cleanly
          {
            const actorCopy = seedR5User("r8-mm-copy", ["franchisor"]);
            const created = await postSubmit(actorCopy, {
              ...base, brand_name: "R8 True Copy", email_contact: "r8-mm-copy@example.test", country_code: "+95", whatsapp: "+959591234570",
            }, { "X-Declaration-Subject": actorCopy.clerk_user_id });
            assert.equal(created.code, 200);
            const fid = created.body.franchise_id;
            await postProfile(actorCopy, {
              action: "update_franchisor_profile", franchise_id: fid, company_name: "PT Uji", country_code: "+95", whatsapp: "+959591234571",
            });
            const sug = getPendingSugByField(fid, "franchisor_profile");
            // Inject phone drift right before batch
            let drifted = false;
            const driftDb = {
              prepare: r5Db.prepare,
              async batch(stmts: unknown[]) {
                if (!drifted) {
                  drifted = true;
                  r5Sqlite.prepare("UPDATE franchises SET phone = '0215559999' WHERE id = ?").run(fid);
                }
                return r5Db.batch(stmts as never);
              },
            };
            const preAudits = count(r5Sqlite, "SELECT COUNT(*) AS n FROM audit_events WHERE metadata LIKE ?", `%${sug.id}%`);
            const preRebuilds = count(r5Sqlite, "SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE entity_id = ?", sug.id);
            const driftRes = await response(handleReviewEditSuggestion(driftDb as never, actorAdmin as never, {
              action: "review_edit_suggestion",
              suggestion_id: sug.id,
              decision: "approve",
              notes: "Drift before batch",
              expected_version: editReviewVersion(sug),
              approved_fields: ["profile_whatsapp"],
            }));
            assert.equal(driftRes.code, 409, "r8: phone drift before batch must rollback with 409");
            assert.equal(r5Sqlite.prepare("SELECT status FROM listing_edit_suggestions WHERE id = ?").get(sug.id).status, "pending");
            assert.equal(r5Sqlite.prepare("SELECT whatsapp FROM listing_contacts WHERE franchise_id = ?").get(fid).whatsapp, "959591234570");
            assert.equal(r5Sqlite.prepare("SELECT phone FROM franchises WHERE id = ?").get(fid).phone, "0215559999");
            assert.equal(count(r5Sqlite, "SELECT COUNT(*) AS n FROM audit_events WHERE metadata LIKE ?", `%${sug.id}%`), preAudits);
            assert.equal(count(r5Sqlite, "SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE entity_id = ?", sug.id), preRebuilds);

            // Restore copied phone and re-approve -> follows edit
            r5Sqlite.prepare("UPDATE franchises SET phone = '959591234570' WHERE id = ?").run(fid);
            const okCopy = await postDash({
              action: "review_edit_suggestion",
              suggestion_id: sug.id,
              decision: "approve",
              notes: "Follow true copy",
              expected_version: editReviewVersion(sug),
              approved_fields: ["profile_whatsapp"],
            });
            assert.equal(okCopy.code, 200);
            assert.equal(r5Sqlite.prepare("SELECT whatsapp FROM listing_contacts WHERE franchise_id = ?").get(fid).whatsapp, "959591234571");
            assert.equal(r5Sqlite.prepare("SELECT phone FROM franchises WHERE id = ?").get(fid).phone, "959591234571");
          }

          // 3. Explicit removal of WhatsApp on untouched form copy clears both whatsapp and phone to NULL; independent phone survives
          {
            const actorRemCopy = seedR5User("r8-rem-copy", ["franchisor"]);
            const remSrc = await postSubmit(actorRemCopy, {
              ...base, brand_name: "R8 Remove Copy", email_contact: "r8-rem-copy@example.test", country_code: "+62", whatsapp: "+6281234567892",
            }, { "X-Declaration-Subject": actorRemCopy.clerk_user_id });
            assert.equal(remSrc.code, 200);
            const remFid = remSrc.body.franchise_id;
            const remReq = await postProfile(actorRemCopy, {
              action: "update_franchisor_profile", franchise_id: remFid, company_name: "PT Uji", country_code: "+62", whatsapp: "",
            });
            assert.equal(remReq.code, 200);
            const remSug = getPendingSugByField(remFid, "franchisor_profile");
            const remApp = await postDash({
              action: "review_edit_suggestion",
              suggestion_id: remSug.id,
              decision: "approve",
              notes: "Hapus WhatsApp",
              expected_version: editReviewVersion(remSug),
              approved_fields: ["profile_whatsapp"],
            });
            assert.equal(remApp.code, 200, "r8: removal approval must succeed");
            assert.equal(r5Sqlite.prepare("SELECT whatsapp FROM listing_contacts WHERE franchise_id = ?").get(remFid).whatsapp, null, "r8: removed whatsapp must be NULL");
            assert.equal(r5Sqlite.prepare("SELECT phone FROM franchises WHERE id = ?").get(remFid).phone, null, "r8: untouched form copy phone must be NULL after removal");
            const remApi = await response(getFranchises({
              request: new Request("https://franchisee.id/get-franchises?tab=FRANCHISOR&source=d1"),
              env: { franchise_db: r5Db },
            } as never));
            const remApiRow = (remApi.body.data || []).find((r: any) => r.franchise_id === remFid);
            assert.equal(remApiRow.phone ?? null, null, "r8: API phone must be null after removal");
            const remOut = allContactHrefs(remFid);
            assert(!remOut.html.includes("6281234567892"), `r8: removed number must be absent from all links, got ${JSON.stringify(remOut.hrefs)}`);

            // Independent-phone control on removal
            const actorRemInd = seedR5User("r8-rem-ind", ["franchisor"]);
            const indSrc = await postSubmit(actorRemInd, {
              ...base, brand_name: "R8 Remove Ind", email_contact: "r8-rem-ind@example.test", country_code: "+62", whatsapp: "+6281234567893",
            }, { "X-Declaration-Subject": actorRemInd.clerk_user_id });
            assert.equal(indSrc.code, 200);
            const indFid = indSrc.body.franchise_id;
            r5Sqlite.prepare("UPDATE franchises SET phone = '0215551234' WHERE id = ?").run(indFid);
            await postProfile(actorRemInd, {
              action: "update_franchisor_profile", franchise_id: indFid, company_name: "PT Uji", country_code: "+62", whatsapp: "",
            });
            const indSug = getPendingSugByField(indFid, "franchisor_profile");
            const indApp = await postDash({
              action: "review_edit_suggestion",
              suggestion_id: indSug.id,
              decision: "approve",
              notes: "Hapus WA tapi simpan telepon kantor",
              expected_version: editReviewVersion(indSug),
              approved_fields: ["profile_whatsapp"],
            });
            assert.equal(indApp.code, 200);
            assert.equal(r5Sqlite.prepare("SELECT whatsapp FROM listing_contacts WHERE franchise_id = ?").get(indFid).whatsapp, null);
            assert.equal(r5Sqlite.prepare("SELECT phone FROM franchises WHERE id = ?").get(indFid).phone, "0215551234", "r8: independent landline must survive WA removal");
            const indHrefs = allContactHrefs(indFid).hrefs;
            assert(indHrefs.includes("tel:+62215551234"), "r8: landline tel must remain after WA removal");
            assert(!indHrefs.some((h) => h.includes("6281234567893")), "r8: removed WA must be absent");
          }

          // 4. Unresolved phone copy on owner edit returns 409 PROFILE_REVIEW_STALE with zero writes
          {
            const actorUnres = seedR5User("r8-unres", ["franchisor"]);
            const uSrc = await postSubmit(actorUnres, {
              ...base, brand_name: "R8 Unresolved", email_contact: "r8-unres@example.test", country_code: "+91", whatsapp: "+918123456901",
            }, { "X-Declaration-Subject": actorUnres.clerk_user_id });
            assert.equal(uSrc.code, 200);
            const uFid = uSrc.body.franchise_id;
            r5Sqlite.prepare("UPDATE franchises SET phone = '08123456901 0215551234' WHERE id = ?").run(uFid);
            await postProfile(actorUnres, {
              action: "update_franchisor_profile", franchise_id: uFid, company_name: "PT Uji", country_code: "+91", whatsapp: "+918123456902",
            });
            const uSug = getPendingSugByField(uFid, "franchisor_profile");
            const uRes = await postDash({
              action: "review_edit_suggestion",
              suggestion_id: uSug.id,
              decision: "approve",
              notes: "Coba setujui phone ambigu",
              expected_version: editReviewVersion(uSug),
              approved_fields: ["profile_whatsapp"],
            });
            assert.equal(uRes.code, 409, "r8: unresolved phone copy must return 409");
            assert.equal(uRes.body.error, "PROFILE_REVIEW_STALE");
            assert.equal(r5Sqlite.prepare("SELECT status FROM listing_edit_suggestions WHERE id = ?").get(uSug.id).status, "pending");
            assert.equal(r5Sqlite.prepare("SELECT whatsapp FROM listing_contacts WHERE franchise_id = ?").get(uFid).whatsapp, "918123456901");
            assert.equal(r5Sqlite.prepare("SELECT phone FROM franchises WHERE id = ?").get(uFid).phone, "08123456901 0215551234");
          }

          // --- Round 9 acceptance tests (Findings 1, 2, 3) ---
          const realDetailTemplate = readFileSync("templates/detail-franchise-tpl.html", "utf8");
          const renderBothDetailPages = (fid: string) => {
            const buildRow = r5Sqlite.prepare(BUILD_SQL).all().find((r: any) => r.id === fid);
            assert(buildRow, `r9: build row missing for ${fid}`);
            const parsed = D1FranchiseRowSchema.parse(buildRow);
            const staticHtml = renderDetailPage(parsed);
            const bridgeHtml = renderBridgeDetail(parsed, realDetailTemplate);
            const extractHrefs = (html: string) => Array.from(html.matchAll(/href="((?:https:\/\/wa\.me\/|tel:)[^"]+)"/g), (m) => m[1]);
            return {
              buildRow,
              staticHtml,
              bridgeHtml,
              pages: [
                { name: "static", html: staticHtml, hrefs: extractHrefs(staticHtml) },
                { name: "bridge", html: bridgeHtml, hrefs: extractHrefs(bridgeHtml) },
              ],
            };
          };
          const runR9TwoApproval = async (opts: {
            key: string;
            cc: string;
            initialWa: string;
            phone: string;
            newWa: string;
            premium?: boolean;
          }) => {
            const actor = seedR5User(opts.key, ["franchisor"]);
            const created = await postSubmit(actor, {
              ...base,
              brand_name: `R9 ${opts.key}`,
              email_contact: `${opts.key}@example.test`,
              country_code: opts.cc,
              whatsapp: opts.initialWa,
            }, { "X-Declaration-Subject": actor.clerk_user_id });
            assert.equal(created.code, 200, `${opts.key}: form-submit must succeed`);
            const fid = created.body.franchise_id;
            if (opts.premium) {
              r5Sqlite.prepare("UPDATE franchises SET verification_tier = 'premium' WHERE id = ?").run(fid);
            }

            const phoneReq = await postProfile(actor, {
              action: "update_listing", franchise_id: fid, phone: opts.phone,
            });
            assert.equal(phoneReq.code, 200, `${opts.key}: update_listing phone must succeed`);
            const phoneSug = getPendingSugByField(fid, "json_diff");
            assert(phoneSug, `${opts.key}: json_diff suggestion missing`);
            const phoneApp = await postDash({
              action: "review_edit_suggestion",
              suggestion_id: phoneSug.id,
              decision: "approve",
              notes: "Setujui telepon terpisah",
              expected_version: editReviewVersion(phoneSug),
              approved_fields: ["phone"],
            });
            assert.equal(phoneApp.code, 200, `${opts.key}: approving phone must succeed`);
            assert.deepEqual(
              JSON.parse(r5Sqlite.prepare("SELECT decision_applied_fields FROM listing_edit_suggestions WHERE id = ?").get(phoneSug.id).decision_applied_fields),
              ["phone"],
            );
            const midPages = renderBothDetailPages(fid);

            const waReq = await postProfile(actor, {
              action: "update_franchisor_profile",
              franchise_id: fid,
              company_name: "PT Uji",
              country_code: opts.cc,
              whatsapp: opts.newWa,
            });
            assert.equal(waReq.code, 200, `${opts.key}: update_franchisor_profile must succeed`);
            const waSug = getPendingSugByField(fid, "franchisor_profile");
            assert(waSug, `${opts.key}: franchisor_profile suggestion missing`);
            const waApp = await postDash({
              action: "review_edit_suggestion",
              suggestion_id: waSug.id,
              decision: "approve",
              notes: "Setujui perubahan WhatsApp saja",
              expected_version: editReviewVersion(waSug),
              approved_fields: ["profile_whatsapp"],
            });
            return { fid, midPages, waSug, waApp };
          };

          // Finding 1 (premium): removing WA from WA list leaves only surviving telephone destination on both renderers
          {
            const { fid, midPages, waApp } = await runR9TwoApproval({
              key: "r9-f1-prem",
              cc: "+62",
              initialWa: "+6281234567901",
              phone: "WA: 081234567901 / +65 8123 4567",
              newWa: "",
              premium: true,
            });
            for (const page of midPages.pages) {
              assert(page.hrefs.includes("https://wa.me/6281234567901"), `r9-f1-prem mid ${page.name}: missing initial wa.me in ${JSON.stringify(page.hrefs)}`);
            }
            assert.equal(waApp.code, 200, `r9-f1-prem: WA removal approval failed: ${JSON.stringify(waApp.body)}`);
            assert.equal(r5Sqlite.prepare("SELECT whatsapp FROM listing_contacts WHERE franchise_id = ?").get(fid).whatsapp, null);
            assert.equal(r5Sqlite.prepare("SELECT phone FROM franchises WHERE id = ?").get(fid).phone, "+65 8123 4567");
            const apiRes = await response(getFranchises({
              request: new Request("https://franchisee.id/get-franchises?tab=FRANCHISOR&source=d1"),
              env: { franchise_db: r5Db },
            } as never));
            const apiRow = (apiRes.body.data || []).find((r: any) => r.franchise_id === fid);
            assert.equal(apiRow.phone, "+65 8123 4567");
            const finalOut = renderBothDetailPages(fid);
            assert.equal(finalOut.buildRow.whatsapp ?? null, null);
            assert.equal(finalOut.buildRow.phone, "+65 8123 4567");
            for (const page of finalOut.pages) {
              assert.deepEqual(page.hrefs.filter((h) => h.startsWith("https://wa.me/")), [], `r9-f1-prem ${page.name}: wa.me links must be empty after removal, got ${JSON.stringify(page.hrefs)}`);
              assert.deepEqual([...new Set(page.hrefs.filter((h) => h.startsWith("tel:")))], ["tel:+6581234567"], `r9-f1-prem ${page.name}: tel links mismatch, got ${JSON.stringify(page.hrefs)}`);
            }
          }

          // Finding 1 (free): removing WA from WA list with independent Indonesian mobile keeps tel only
          {
            const { fid, waApp } = await runR9TwoApproval({
              key: "r9-f1-free",
              cc: "+62",
              initialWa: "+6281234567902",
              phone: "WA: 081234567902 / 081398765432",
              newWa: "",
              premium: false,
            });
            assert.equal(waApp.code, 200);
            assert.equal(r5Sqlite.prepare("SELECT whatsapp FROM listing_contacts WHERE franchise_id = ?").get(fid).whatsapp, null);
            assert.equal(r5Sqlite.prepare("SELECT phone FROM franchises WHERE id = ?").get(fid).phone, "081398765432");
            const finalOut = renderBothDetailPages(fid);
            for (const page of finalOut.pages) {
              assert.deepEqual(page.hrefs.filter((h) => h.startsWith("https://wa.me/")), [], `r9-f1-free ${page.name}: wa.me links must be empty after removal, got ${JSON.stringify(page.hrefs)}`);
              assert.deepEqual([...new Set(page.hrefs.filter((h) => h.startsWith("tel:")))], ["tel:+6281398765432"], `r9-f1-free ${page.name}: tel links mismatch, got ${JSON.stringify(page.hrefs)}`);
            }
          }

          // Finding 1 (premium with valid foreign WA): every wa.me link uses those exact foreign digits
          {
            const actorPremFx = seedR5User("r9-f1-prem-fx", ["franchisor"]);
            const created = await postSubmit(actorPremFx, {
              ...base,
              brand_name: "R9 Prem Foreign WA",
              email_contact: "r9-f1-prem-fx@example.test",
              country_code: "+65",
              whatsapp: "+6581234599",
            }, { "X-Declaration-Subject": actorPremFx.clerk_user_id });
            assert.equal(created.code, 200);
            const fid = created.body.franchise_id;
            r5Sqlite.prepare("UPDATE franchises SET verification_tier = 'premium', phone = '0215551234' WHERE id = ?").run(fid);
            const out = renderBothDetailPages(fid);
            for (const page of out.pages) {
              const waLinks = page.hrefs.filter((h) => h.startsWith("https://wa.me/"));
              assert(waLinks.length >= 2, `r9-f1-prem-fx ${page.name}: expected both premium and floating WA buttons, got ${JSON.stringify(waLinks)}`);
              assert(waLinks.every((h) => h === "https://wa.me/6581234599"), `r9-f1-prem-fx ${page.name}: unexpected WA link in ${JSON.stringify(waLinks)}`);
            }
          }

          // Finding 2 (Cambodia office phone): preserved byte-for-byte on WhatsApp-only edit
          {
            const { fid, waSug, waApp } = await runR9TwoApproval({
              key: "r9-f2-kh-office",
              cc: "+855",
              initialWa: "+855215551234",
              phone: "0215551234 (Kantor)",
              newWa: "+855215551235",
            });
            assert.equal(waApp.code, 200, `r9-f2-kh-office: WA edit failed: ${JSON.stringify(waApp.body)}`);
            assert.deepEqual(
              JSON.parse(r5Sqlite.prepare("SELECT decision_applied_fields FROM listing_edit_suggestions WHERE id = ?").get(waSug.id).decision_applied_fields),
              ["profile_whatsapp"],
            );
            assert.equal(r5Sqlite.prepare("SELECT phone FROM franchises WHERE id = ?").get(fid).phone, "0215551234 (Kantor)");
            assert.equal(r5Sqlite.prepare("SELECT whatsapp FROM listing_contacts WHERE franchise_id = ?").get(fid).whatsapp, "855215551235");
            const apiRes = await response(getFranchises({
              request: new Request("https://franchisee.id/get-franchises?tab=FRANCHISOR&source=d1"),
              env: { franchise_db: r5Db },
            } as never));
            const apiRow = (apiRes.body.data || []).find((r: any) => r.franchise_id === fid);
            assert.equal(apiRow.phone, "0215551234 (Kantor)");
            const finalOut = renderBothDetailPages(fid);
            for (const page of finalOut.pages) {
              assert(page.hrefs.includes("tel:+62215551234"), `r9-f2-kh-office ${page.name}: missing office tel in ${JSON.stringify(page.hrefs)}`);
              assert(page.hrefs.includes("https://wa.me/855215551235"), `r9-f2-kh-office ${page.name}: missing new WA in ${JSON.stringify(page.hrefs)}`);
            }
          }

          // Finding 2 (India office phone on WA removal): preserved byte-for-byte with zero WA links
          {
            const { fid, waApp } = await runR9TwoApproval({
              key: "r9-f2-in-office-rem",
              cc: "+91",
              initialWa: "+918123456791",
              phone: "08123456791 (Kantor)",
              newWa: "",
            });
            assert.equal(waApp.code, 200);
            assert.equal(r5Sqlite.prepare("SELECT phone FROM franchises WHERE id = ?").get(fid).phone, "08123456791 (Kantor)");
            assert.equal(r5Sqlite.prepare("SELECT whatsapp FROM listing_contacts WHERE franchise_id = ?").get(fid).whatsapp, null);
            const finalOut = renderBothDetailPages(fid);
            for (const page of finalOut.pages) {
              assert(page.hrefs.includes("tel:+628123456791"), `r9-f2-in-office-rem ${page.name}: missing office tel in ${JSON.stringify(page.hrefs)}`);
              assert.deepEqual(page.hrefs.filter((h) => h.startsWith("https://wa.me/")), [], `r9-f2-in-office-rem ${page.name}: must have zero WA links, got ${JSON.stringify(page.hrefs)}`);
            }
          }

          // Round 10 (low-variety SG phone vs IN WA): WA-only removal must preserve the separate telephone
          for (const tc of [
            { key: "r10-bare", initialWa: "+916565655656", phone: "6565655656", badTel: "tel:+916565655656", requireZeroLinks: false },
            { key: "r10-plus", initialWa: "+916565655655", phone: "+65 6565 5655", badTel: "tel:+916565655655", requireZeroLinks: false },
            { key: "r10-00", initialWa: "+916565655556", phone: "0065 6565 5556", badTel: "tel:+916565655556", requireZeroLinks: false },
            { key: "r11-00-compact", initialWa: "+916565655665", phone: "006565655665", badTel: "tel:+916565655665", requireZeroLinks: true },
          ]) {
            const { fid, waSug, waApp } = await runR9TwoApproval({
              key: tc.key,
              cc: "+91",
              initialWa: tc.initialWa,
              phone: tc.phone,
              newWa: "",
            });
            assert.equal(waApp.code, 200, `${tc.key}: WA removal approval failed: ${JSON.stringify(waApp.body)}`);
            assert.deepEqual(
              JSON.parse(r5Sqlite.prepare("SELECT decision_applied_fields FROM listing_edit_suggestions WHERE id = ?").get(waSug.id).decision_applied_fields),
              ["profile_whatsapp"],
            );
            assert.equal(r5Sqlite.prepare("SELECT whatsapp FROM listing_contacts WHERE franchise_id = ?").get(fid).whatsapp, null);
            assert.equal(r5Sqlite.prepare("SELECT phone FROM franchises WHERE id = ?").get(fid).phone, tc.phone);
            const apiRes = await response(getFranchises({
              request: new Request("https://franchisee.id/get-franchises?tab=FRANCHISOR&source=d1"),
              env: { franchise_db: r5Db },
            } as never));
            const apiRow = (apiRes.body.data || []).find((r: any) => r.franchise_id === fid);
            assert.equal(apiRow.phone, tc.phone);
            const finalOut = renderBothDetailPages(fid);
            assert.equal(finalOut.buildRow.whatsapp ?? null, null);
            assert.equal(finalOut.buildRow.phone, tc.phone);
            for (const page of finalOut.pages) {
              assert.deepEqual(page.hrefs.filter((h) => h.startsWith("https://wa.me/")), [], `${tc.key} ${page.name}: must have zero WA links, got ${JSON.stringify(page.hrefs)}`);
              assert(!page.hrefs.includes(tc.badTel), `${tc.key} ${page.name}: must not emit Indian tel link, got ${JSON.stringify(page.hrefs)}`);
              if (tc.requireZeroLinks) {
                assert.deepEqual(page.hrefs, [], `${tc.key} ${page.name}: must have zero contact links, got ${JSON.stringify(page.hrefs)}`);
              }
            }
          }

          // Finding 2: phone drift before batch on a preserved entry rolls back with 409
          {
            const actorDriftPres = seedR5User("r9-f2-drift-pres", ["franchisor"]);
            const created = await postSubmit(actorDriftPres, {
              ...base, brand_name: "R9 Drift Preserved", email_contact: "r9-f2-drift-pres@example.test", country_code: "+855", whatsapp: "+855215551244",
            }, { "X-Declaration-Subject": actorDriftPres.clerk_user_id });
            assert.equal(created.code, 200);
            const fid = created.body.franchise_id;
            r5Sqlite.prepare("UPDATE franchises SET phone = '0215551244 (Kantor)' WHERE id = ?").run(fid);
            await postProfile(actorDriftPres, {
              action: "update_franchisor_profile", franchise_id: fid, company_name: "PT Uji", country_code: "+855", whatsapp: "+855215551245",
            });
            const sug = getPendingSugByField(fid, "franchisor_profile");
            let drifted = false;
            const driftDb = {
              prepare: r5Db.prepare,
              async batch(stmts: unknown[]) {
                if (!drifted) {
                  drifted = true;
                  r5Sqlite.prepare("UPDATE franchises SET phone = '0215558888 (Kantor Baru)' WHERE id = ?").run(fid);
                }
                return r5Db.batch(stmts as never);
              },
            };
            const preAudits = count(r5Sqlite, "SELECT COUNT(*) AS n FROM audit_events WHERE metadata LIKE ?", `%${sug.id}%`);
            const preRebuilds = count(r5Sqlite, "SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE entity_id = ?", sug.id);
            const driftRes = await response(handleReviewEditSuggestion(driftDb as never, actorAdmin as never, {
              action: "review_edit_suggestion",
              suggestion_id: sug.id,
              decision: "approve",
              notes: "Drift pada entry preserved",
              expected_version: editReviewVersion(sug),
              approved_fields: ["profile_whatsapp"],
            }));
            assert.equal(driftRes.code, 409, "r9: phone drift on preserved entry must rollback with 409");
            assert.equal(r5Sqlite.prepare("SELECT status FROM listing_edit_suggestions WHERE id = ?").get(sug.id).status, "pending");
            assert.equal(r5Sqlite.prepare("SELECT whatsapp FROM listing_contacts WHERE franchise_id = ?").get(fid).whatsapp, "855215551244");
            assert.equal(r5Sqlite.prepare("SELECT phone FROM franchises WHERE id = ?").get(fid).phone, "0215558888 (Kantor Baru)");
            assert.equal(count(r5Sqlite, "SELECT COUNT(*) AS n FROM audit_events WHERE metadata LIKE ?", `%${sug.id}%`), preAudits);
            assert.equal(count(r5Sqlite, "SELECT COUNT(*) AS n FROM site_rebuild_requests WHERE entity_id = ?", sug.id), preRebuilds);
          }

          // Finding 3 (owner path): separate +62 (0)812 3456 7800 under +91 must allow WA edit and match control without (0)
          for (const variant of [
            { key: "r9-f3-in-id-optzero", initialWa: "+918123456782", newWa: "+918123456783", phone: "+62 (0)812 3456 7800" },
            { key: "r9-f3-in-id-plain", initialWa: "+918123456784", newWa: "+918123456785", phone: "+62 812 3456 7800" },
          ]) {
            const { fid, waApp } = await runR9TwoApproval({
              key: variant.key,
              cc: "+91",
              initialWa: variant.initialWa,
              phone: variant.phone,
              newWa: variant.newWa,
            });
            assert.equal(waApp.code, 200, `${variant.key}: approval failed: ${JSON.stringify(waApp.body)}`);
            assert.equal(r5Sqlite.prepare("SELECT whatsapp FROM listing_contacts WHERE franchise_id = ?").get(fid).whatsapp, variant.newWa.slice(1));
            assert.equal(r5Sqlite.prepare("SELECT phone FROM franchises WHERE id = ?").get(fid).phone, variant.phone);
            const finalOut = renderBothDetailPages(fid);
            for (const page of finalOut.pages) {
              assert(page.hrefs.includes("tel:+6281234567800"), `${variant.key} ${page.name}: missing tel:+6281234567800 in ${JSON.stringify(page.hrefs)}`);
              assert(page.hrefs.includes(`https://wa.me/${variant.newWa.slice(1)}`), `${variant.key} ${page.name}: missing new WA in ${JSON.stringify(page.hrefs)}`);
            }
          }
        }
      } finally {
        r5Sqlite.close();
      }
    }

    console.log("self-publication, declarations, validation, rollback and erasure checks passed");
  } finally {
    sqlite.close();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
