import { PUBLIC_LISTING_PREDICATE } from "./public-predicate.mjs";

export const BUILD_SITE_ID = "site_franchisee_id";

export const PUBLIC_LISTING_PROJECTION_FIELDS = Object.freeze([
  "id", "brand_name", "slug", "category", "subcategory", "label", "status", "verification_tier",
  "source_sheet", "year_established", "city_origin", "brand_country", "outlet_type", "target_market",
  "location_requirement", "min_area_sqm", "min_staff_count", "setup_duration_days", "rent_cost_text",
  "contract_duration_months", "fee_license_idr", "fee_capex_idr", "fee_construction_idr",
  "working_capital_idr", "additional_cost_notes", "total_investment_idr", "min_investment_idr",
  "max_investment_idr", "estimated_bep_months", "estimated_bep_min_months", "estimated_bep_max_months",
  "omzet_monthly_idr", "omzet_monthly_min_idr", "omzet_monthly_max_idr", "hpp_percent", "net_profit_percent",
  "net_profit_monthly_min_idr", "net_profit_monthly_max_idr", "royalty_percent", "royalty_basis",
  "royalty_period", "short_desc", "full_desc", "support_system", "phone", "office_address",
  "outlets_location", "structured_locations", "logo_url", "cover_url", "gallery_urls", "video_url",
  "proposal_url", "company_name", "pic_name", "email_contact", "whatsapp", "website_url",
  "instagram_url", "facebook_url", "tiktok_url", "youtube_url", "linkedin_url", "package_name",
  "package_price_idr", "package_min_capital_idr", "package_max_capital_idr", "canonical_url",
  "publication_status", "is_primary", "first_published_at", "updated_at", "listing_declared", "stpw_number",
  "brand_proof_checked", "brand_proof_grant_type", "brand_proof_brand_name",
  "brand_proof_registration_number", "brand_proof_class", "brand_proof_holder_name", "brand_proof_expiry_date",
  "brand_proof_checked_at",
]);

export const ACTIVE_PACKAGE_ORDER_SQL = "display_order ASC, created_at ASC, id ASC";

const IDENT_RE = /^[a-z_][a-z0-9_]*$/i;

function assertAlias(value, label) {
  if (typeof value !== "string" || !IDENT_RE.test(value)) {
    throw new Error(`invalid ${label}`);
  }
  return value;
}

export function activePackageIdSubquerySql(franchiseAlias = "f", alias = "pkg") {
  const fa = assertAlias(franchiseAlias, "franchise alias");
  const pa = assertAlias(alias, "package alias");
  return `SELECT ${pa}.id FROM franchise_packages ${pa} WHERE ${pa}.franchise_id = ${fa}.id AND ${pa}.is_active = 1 ORDER BY ${pa}.display_order ASC, ${pa}.created_at ASC, ${pa}.id ASC LIMIT 1`;
}

export function structuredLocationsSubquerySql(franchiseAlias = "f") {
  const fa = assertAlias(franchiseAlias, "franchise alias");
  return `(SELECT COALESCE(json_group_array(json_object('city',s.city,'slug',s.slug,'province',s.province,'location_type',s.location_type,'location_text',s.location_text,'source_field',s.source_field,'confidence_score',s.confidence_score)),'[]') FROM (SELECT l.city,l.slug,l.province,fl.location_type,fl.location_text,fl.source_field,fl.confidence_score FROM franchise_locations fl LEFT JOIN locations l ON l.id=fl.location_id WHERE fl.franchise_id=${fa}.id AND l.city IS NOT NULL AND (fl.source_field='owner_profile' OR NOT EXISTS (SELECT 1 FROM franchise_locations manual WHERE manual.franchise_id=${fa}.id AND manual.source_field='owner_profile')) ORDER BY CASE fl.source_field WHEN 'owner_profile' THEN 0 ELSE 1 END,CASE fl.location_type WHEN 'head_office' THEN 0 WHEN 'origin' THEN 1 WHEN 'outlet' THEN 2 ELSE 3 END,COALESCE(l.city,fl.location_text) ASC,COALESCE(l.slug,'') ASC,COALESCE(l.province,'') ASC,fl.id ASC) s)`;
}

export function unexpectedListingContactExistsSql(franchiseAlias = "f") {
  const fa = assertAlias(franchiseAlias, "franchise alias");
  return `EXISTS (SELECT 1 FROM listing_contacts lc_ex WHERE lc_ex.franchise_id = ${fa}.id)`;
}

export const LISTING_CONTACT_KEYS = Object.freeze([
  "company_name", "pic_name", "email_contact", "whatsapp",
  "website_url", "instagram_url", "facebook_url", "tiktok_url", "youtube_url", "linkedin_url",
]);

export const FRANCHISE_BUSINESS_FIELDS = Object.freeze([
  "id", "brand_name", "category", "subcategory", "label", "status", "verification_tier",
  "source_sheet", "year_established", "city_origin", "brand_country", "outlet_type", "target_market",
  "location_requirement", "min_area_sqm", "min_staff_count", "setup_duration_days", "rent_cost_text",
  "contract_duration_months", "fee_license_idr", "fee_capex_idr", "fee_construction_idr",
  "working_capital_idr", "additional_cost_notes", "total_investment_idr", "min_investment_idr",
  "max_investment_idr", "estimated_bep_months", "estimated_bep_min_months", "estimated_bep_max_months",
  "omzet_monthly_idr", "omzet_monthly_min_idr", "omzet_monthly_max_idr", "hpp_percent", "net_profit_percent",
  "net_profit_monthly_min_idr", "net_profit_monthly_max_idr", "royalty_percent", "royalty_basis",
  "royalty_period", "short_desc", "full_desc", "support_system", "phone", "office_address",
  "logo_url", "cover_url", "gallery_urls", "video_url", "proposal_url", "outlets_location",
]);

export function effectiveContactSqlExpr(column, { useListingContact = true, profileGuardExpr = null } = {}) {
  if (!IDENT_RE.test(column)) throw new Error("invalid contact column");
  if (useListingContact) {
    return `CASE WHEN lc.franchise_id IS NOT NULL THEN lc.${column} ELSE fp.${column} END`;
  }
  if (profileGuardExpr) {
    return `CASE WHEN ${profileGuardExpr} THEN fp.${column} ELSE NULL END`;
  }
  return `fp.${column}`;
}

export function effectiveBrandProofSelectColsSql(bpAlias = "bp", siteAlias = "p", options = {}) {
  const b = assertAlias(bpAlias, "brand proof alias");
  const s = assertAlias(siteAlias, "site alias");
  const allowTestPolicy = Boolean(options && options.allowTestPolicy === true);
  // Uses single LEFT JOINed bpg/bpp/bpc/bpu plus EXISTS on user_roles (never JOINs
  // user_roles, so an owner holding both network and site roles produces exactly 1 row!).
  // Enforces full policy qualification (enabled, not suspended, approved pyHanko route/version,
  // non-test policy in production) and required active requester identity (F10).
  // Public expiry date is ALWAYS the certificate's protection_end; permission_end acts
  // strictly as an eligibility cutoff via effective_end_at.
  // Conservative missed-refresh safeguard suppresses badges that cannot safely last
  // through the configured max_build_refresh_window_hours.
  const testPolicyClause = allowTestPolicy ? "" : " AND bpp.is_test_policy = 0";
  const validExpr = `${b}.id IS NOT NULL`
    + ` AND bpg.generation = ${b}.material_generation`
    + ` AND bpp.policy_version IS NOT NULL AND bpp.enabled = 1 AND bpp.suspended_at IS NULL`
    + ` AND bpp.verifier_route = 'actions_pyhanko' AND bpp.verifier_version = 'pyhanko-0.38.2-v1'`
    + testPolicyClause
    + ` AND (bpc.control_key IS NULL OR instr(bpc.suspended_policy_versions_json, '"' || ${b}.policy_version || '"') = 0)`
    + ` AND bpu.status = 'active'`
    + ` AND EXISTS (SELECT 1 FROM user_roles bpr WHERE bpr.user_id = ${b}.target_owner_user_id AND bpr.role = 'franchisor' AND (bpr.scope_type = 'network' OR bpr.site_id = ${s}.site_id))`
    + ` AND ${b}.requester_identity_id IS NOT NULL`
    + ` AND EXISTS (SELECT 1 FROM user_identities bpui WHERE bpui.id = ${b}.requester_identity_id AND bpui.user_id = ${b}.requester_user_id AND bpui.revoked_at IS NULL)`
    + ` AND ${b}.protection_start <= date('now')`
    + ` AND ((${b}.effective_end_at IS NOT NULL AND datetime('now', '+' || COALESCE(bpc.max_build_refresh_window_hours, 24) || ' hours') <= ${b}.effective_end_at AND datetime('now') < ${b}.effective_end_at) OR (${b}.effective_end_at IS NULL AND date('now') < ${b}.protection_end AND (${b}.permission_end IS NULL OR date('now') < ${b}.permission_end)))`;
  return [
    `CASE WHEN (${validExpr}) THEN 1 ELSE 0 END AS brand_proof_checked`,
    `CASE WHEN (${validExpr}) THEN ${b}.grant_type ELSE NULL END AS brand_proof_grant_type`,
    `CASE WHEN (${validExpr}) THEN ${b}.cert_brand_name ELSE NULL END AS brand_proof_brand_name`,
    `CASE WHEN (${validExpr}) THEN ${b}.registration_number ELSE NULL END AS brand_proof_registration_number`,
    `CASE WHEN (${validExpr}) THEN ${b}.cert_class ELSE NULL END AS brand_proof_class`,
    `CASE WHEN (${validExpr}) THEN ${b}.holder_display_name ELSE NULL END AS brand_proof_holder_name`,
    `CASE WHEN (${validExpr}) THEN ${b}.protection_end ELSE NULL END AS brand_proof_expiry_date`,
    `CASE WHEN (${validExpr}) THEN substr(${b}.decision_at, 1, 10) ELSE NULL END AS brand_proof_checked_at`,
  ].join(",");
}

export function effectiveBrandProofJoinSql(bpAlias = "bp", franchiseAlias = "f", pubAlias = "p") {
  const b = assertAlias(bpAlias, "brand proof alias");
  const f = assertAlias(franchiseAlias, "franchise alias");
  const p = assertAlias(pubAlias, "publication alias");
  return [
    `LEFT JOIN brand_proofs ${b} ON ${b}.site_id = ${p}.site_id AND ${b}.publication_id = ${p}.id AND ${b}.franchise_id = ${f}.id AND ${b}.purpose = 'badge' AND ${b}.state = 'granted' AND ${b}.target_owner_user_id IS ${f}.owner_user_id`,
    `LEFT JOIN brand_proof_generations bpg ON bpg.site_id = ${p}.site_id AND bpg.publication_id = ${p}.id`,
    `LEFT JOIN brand_proof_policies bpp ON bpp.policy_version = ${b}.policy_version`,
    `LEFT JOIN brand_proof_control bpc ON bpc.control_key = ${p}.site_id`,
    `LEFT JOIN users bpu ON bpu.id = ${b}.target_owner_user_id`,
  ].join(" ");
}

export function buildListingSql(siteId = BUILD_SITE_ID, options = {}) {
  if (typeof siteId !== "string" || !/^[a-z0-9_]{1,80}$/.test(siteId)) throw new Error("invalid build site id");
  const activePkgIdSql = activePackageIdSubquerySql("f", "pkg_sel");
  const franchiseCols = FRANCHISE_BUSINESS_FIELDS.map((col) => `f.${col}`);
  const contactCols = LISTING_CONTACT_KEYS.map((col) => `${effectiveContactSqlExpr(col, { useListingContact: true })} AS ${col}`);
  const selectList = [
    franchiseCols[0],
    franchiseCols[1],
    "p.slug",
    ...franchiseCols.slice(2),
    `${structuredLocationsSubquerySql("f")} structured_locations`,
    ...contactCols,
    "pkg.package_name AS package_name",
    "pkg.price_idr AS package_price_idr",
    "pkg.min_capital_idr AS package_min_capital_idr",
    "pkg.max_capital_idr AS package_max_capital_idr",
    "CASE WHEN ld.attempt_id IS NOT NULL AND lda.id IS NOT NULL AND ld.authority=1 AND ld.truth=1 THEN 1 ELSE 0 END AS listing_declared",
    "CASE WHEN ld.attempt_id IS NOT NULL AND lda.id IS NOT NULL AND ld.authority=1 AND ld.truth=1 THEN ld.stpw_number ELSE NULL END AS stpw_number",
    effectiveBrandProofSelectColsSql("bp", "p", options),
    "p.canonical_url",
    "p.publication_status",
    "p.is_primary",
    "p.first_published_at",
    "f.updated_at",
  ].join(",");
  return `SELECT ${selectList} FROM franchises f JOIN franchise_site_publications p ON p.franchise_id=f.id LEFT JOIN franchisor_profiles fp ON fp.id=f.franchisor_profile_id LEFT JOIN listing_contacts lc ON lc.franchise_id=f.id AND lc.owner_user_id=f.owner_user_id LEFT JOIN franchise_packages pkg ON pkg.id=(${activePkgIdSql}) LEFT JOIN listing_declarations ld ON ld.franchise_id=f.id AND ld.site_id=p.site_id AND ld.user_id=f.owner_user_id LEFT JOIN franchisor_submission_attempts lda ON lda.id=ld.attempt_id AND lda.kind='brand' AND lda.status='approved' AND lda.franchise_id=f.id AND lda.user_id=ld.user_id ${effectiveBrandProofJoinSql("bp", "f", "p")} WHERE p.site_id='${siteId}' AND ${PUBLIC_LISTING_PREDICATE} ORDER BY CASE f.verification_tier WHEN 'premium' THEN 4 WHEN 'verified' THEN 3 WHEN 'free' THEN 2 WHEN 'unclaimed' THEN 1 ELSE 0 END DESC,f.brand_name ASC;`;
}

export const BUILD_LISTING_SQL = buildListingSql();

export function buildRemovedListingSlugsSql(siteId = BUILD_SITE_ID) {
  if (typeof siteId !== "string" || !/^[a-z0-9_]{1,80}$/.test(siteId)) throw new Error("invalid build site id");
  return `SELECT p.slug AS slug FROM franchise_site_publications p JOIN franchises f ON f.id=p.franchise_id WHERE p.site_id='${siteId}' AND p.first_published_at IS NOT NULL AND NOT (${PUBLIC_LISTING_PREDICATE}) ORDER BY p.slug ASC`;
}

export const REMOVED_LISTING_SLUGS_SQL = buildRemovedListingSlugsSql();

export function jsonObjectSql(pairs) {
  const sorted = [...pairs].sort(([a], [b]) => a.localeCompare(b));
  if (sorted.length > 45) {
    throw new Error(`json_object argument budget exceeded (${sorted.length} pairs)`);
  }
  const args = sorted.map(([key, expr]) => `'${key.replace(/'/g, "''")}',${expr}`);
  return `json_object(${args.join(",")})`;
}

// Grouped JSON snapshot covering every visitor-facing business field from the shared
// projection plus private eligibility fields. Each nested json_object stays well below
// SQLite's 100-argument function limit.
export function pendingSnapshotJsonSql({
  reviewAlias = "r",
  franchiseAlias = "f",
  publicationAlias = "p",
  profileAlias = "fp",
  packageAlias = "pkg",
} = {}) {
  const r = assertAlias(reviewAlias, "review alias");
  const f = assertAlias(franchiseAlias, "franchise alias");
  const p = assertAlias(publicationAlias, "publication alias");
  const fp = assertAlias(profileAlias, "profile alias");
  const pkg = assertAlias(packageAlias, "package alias");
  const fpOwn = `${fp}.user_id=${r}.applicant_user_id`;
  const maskedFp = (col) => `CASE WHEN ${fpOwn} THEN ${fp}.${col} ELSE NULL END`;

  const reviewObj = jsonObjectSql([
    ["applicant_user_id", `${r}.applicant_user_id`],
    ["franchise_id", `${r}.franchise_id`],
    ["review_created_at", `${r}.created_at`],
    ["review_id", `${r}.id`],
    ["review_notes", `${r}.review_notes`],
    ["review_status", `${r}.status`],
    ["review_updated_at", `${r}.updated_at`],
    ["reviewed_at", `${r}.reviewed_at`],
    ["reviewed_by_user_id", `${r}.reviewed_by_user_id`],
    ["trademark_notice", `${r}.trademark_notice`],
    ["trademark_notice_set_at", `${r}.trademark_notice_set_at`],
    ["trademark_notice_set_by", `${r}.trademark_notice_set_by`],
  ]);

  const identityObj = jsonObjectSql([
    ["brand_name", `${f}.brand_name`],
    ["category", `${f}.category`],
    ["franchise_status", `${f}.status`],
    ["franchise_updated_at", `${f}.updated_at`],
    ["franchisor_profile_id", `${f}.franchisor_profile_id`],
    ["id", `${f}.id`],
    ["label", `${f}.label`],
    ["owner_user_id", `${f}.owner_user_id`],
    ["slug", `${f}.slug`],
    ["source_sheet", `${f}.source_sheet`],
    ["source_site_id", `${f}.source_site_id`],
    ["subcategory", `${f}.subcategory`],
    ["verification_tier", `${f}.verification_tier`],
  ]);

  const detailsObj = jsonObjectSql([
    ["brand_country", `${f}.brand_country`],
    ["city_origin", `${f}.city_origin`],
    ["contract_duration_months", `${f}.contract_duration_months`],
    ["full_desc", `${f}.full_desc`],
    ["location_requirement", `${f}.location_requirement`],
    ["min_area_sqm", `${f}.min_area_sqm`],
    ["min_staff_count", `${f}.min_staff_count`],
    ["office_address", `${f}.office_address`],
    ["outlet_type", `${f}.outlet_type`],
    ["rent_cost_text", `${f}.rent_cost_text`],
    ["setup_duration_days", `${f}.setup_duration_days`],
    ["short_desc", `${f}.short_desc`],
    ["support_system", `${f}.support_system`],
    ["target_market", `${f}.target_market`],
    ["year_established", `${f}.year_established`],
  ]);

  const figuresObj = jsonObjectSql([
    ["additional_cost_notes", `${f}.additional_cost_notes`],
    ["estimated_bep_max_months", `${f}.estimated_bep_max_months`],
    ["estimated_bep_min_months", `${f}.estimated_bep_min_months`],
    ["estimated_bep_months", `${f}.estimated_bep_months`],
    ["fee_capex_idr", `${f}.fee_capex_idr`],
    ["fee_construction_idr", `${f}.fee_construction_idr`],
    ["fee_license_idr", `${f}.fee_license_idr`],
    ["hpp_percent", `${f}.hpp_percent`],
    ["max_investment_idr", `${f}.max_investment_idr`],
    ["min_investment_idr", `${f}.min_investment_idr`],
    ["net_profit_monthly_max_idr", `${f}.net_profit_monthly_max_idr`],
    ["net_profit_monthly_min_idr", `${f}.net_profit_monthly_min_idr`],
    ["net_profit_percent", `${f}.net_profit_percent`],
    ["omzet_monthly_idr", `${f}.omzet_monthly_idr`],
    ["omzet_monthly_max_idr", `${f}.omzet_monthly_max_idr`],
    ["omzet_monthly_min_idr", `${f}.omzet_monthly_min_idr`],
    ["royalty_basis", `${f}.royalty_basis`],
    ["royalty_percent", `${f}.royalty_percent`],
    ["royalty_period", `${f}.royalty_period`],
    ["total_investment_idr", `${f}.total_investment_idr`],
    ["working_capital_idr", `${f}.working_capital_idr`],
  ]);

  const mediaLocationsObj = jsonObjectSql([
    ["cover_url", `${f}.cover_url`],
    ["gallery_urls", `${f}.gallery_urls`],
    ["logo_url", `${f}.logo_url`],
    ["outlets_location", `${f}.outlets_location`],
    ["phone", `${f}.phone`],
    ["proposal_url", `${f}.proposal_url`],
    ["structured_locations", structuredLocationsSubquerySql(f)],
    ["video_url", `${f}.video_url`],
  ]);

  const publicationObj = jsonObjectSql([
    ["publication_canonical_url", `${p}.canonical_url`],
    ["publication_first_published_at", `${p}.first_published_at`],
    ["publication_id", `${p}.id`],
    ["publication_site_id", `${p}.site_id`],
    ["publication_slug", `${p}.slug`],
    ["publication_status", `${p}.publication_status`],
    ["publication_updated_at", `${p}.updated_at`],
  ]);

  const profileObj = jsonObjectSql([
    ...LISTING_CONTACT_KEYS.map((col) => [col, maskedFp(col)]),
    ["country_code", maskedFp("country_code")],
    ["haki_number", maskedFp("haki_number")],
    ["haki_status", maskedFp("haki_status")],
    ["nib_number", maskedFp("nib_number")],
    ["profile_id", `${fp}.id`],
    ["profile_updated_at", maskedFp("updated_at")],
    ["profile_user_id", `${fp}.user_id`],
  ]);

  const packageObj = jsonObjectSql([
    ["package_description", `${pkg}.description`],
    ["package_id", `${pkg}.id`],
    ["package_max_capital_idr", `${pkg}.max_capital_idr`],
    ["package_min_capital_idr", `${pkg}.min_capital_idr`],
    ["package_name", `${pkg}.package_name`],
    ["package_price_idr", `${pkg}.price_idr`],
    ["package_updated_at", `${pkg}.updated_at`],
  ]);

  return jsonObjectSql([
    ["details", detailsObj],
    ["figures", figuresObj],
    ["identity", identityObj],
    ["media_locations", mediaLocationsObj],
    ["package", packageObj],
    ["profile", profileObj],
    ["publication", publicationObj],
    ["review", reviewObj],
  ]);
}

export function canonicalProjectionJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalProjectionJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalProjectionJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value === undefined ? null : value);
}
