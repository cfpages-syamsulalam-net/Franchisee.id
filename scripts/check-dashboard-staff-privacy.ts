// @ts-nocheck -- offline test fixture, run with tsx
import assert from "node:assert/strict";

// @ts-ignore Pages Functions are JavaScript modules without generated declarations.
import { effectiveDashboardRoles } from "../functions/dashboard-data.js";

const SITE = "site_franchisee_id";
const SIBLING = "site_franchisor_id";

const adminNetwork = [{ role: "admin", scope_type: "network", scope_id: "network", site_id: null }];
const staffNetwork = [{ role: "staff", scope_type: "network", scope_id: "network", site_id: null }];
const staffSite = [{ role: "staff", scope_type: "site", scope_id: SITE, site_id: SITE }];
const staffSiteNoSiteId = [{ role: "staff", scope_type: "site", scope_id: SITE, site_id: null }];
const siblingOnly = [{ role: "staff", scope_type: "site", scope_id: SIBLING, site_id: SIBLING }];
const siblingAdminNetworkMix = [
  { role: "admin", scope_type: "network", scope_id: "network", site_id: null },
  { role: "staff", scope_type: "site", scope_id: SIBLING, site_id: SIBLING },
];
const malformed = [{ role: "staff", scope_type: "site", scope_id: SITE }]; // missing site_id is fine actually
const contradictorySite = [{ role: "staff", scope_type: "site", scope_id: SITE, site_id: SIBLING }];
const wrongRole = [{ role: "franchisee", scope_type: "site", scope_id: SITE, site_id: SITE }];
const absent = null;

function expectGrants(label, roles, expectedEffective) {
  const got = effectiveDashboardRoles(roles);
  const gotRoles = got.map((r) => r.role);
  assert.deepEqual(
    gotRoles,
    expectedEffective,
    `${label}: expected effective roles ${JSON.stringify(expectedEffective)}, got ${JSON.stringify(gotRoles)}`,
  );
}

export async function main() {
  expectGrants("network admin is effective", adminNetwork, ["admin"]);
  expectGrants("network staff is effective", staffNetwork, ["staff"]);
  expectGrants("site staff matching scope is effective", staffSite, ["staff"]);
  expectGrants("site staff with null site_id is effective", staffSiteNoSiteId, ["staff"]);
  expectGrants("sibling-only staff is denied", siblingOnly, []);
  expectGrants("sibling staff plus network admin keeps network admin only", siblingAdminNetworkMix, ["admin"]);
  expectGrants("contradictory site id is denied", contradictorySite, []);
  expectGrants("non-dashboard role is denied", wrongRole, []);
  expectGrants("absent roles are denied", absent, []);
  assert.deepEqual(effectiveDashboardRoles([]), [], "empty role list is denied");

  // Pre-fix behaviour replica: role-name-only checks accepted sibling-only staff,
  // because no scope filter existed. The fixed function must not.
  const preFixSibling = siblingOnly.some((r) => r.role === "admin" || r.role === "staff");
  assert.equal(preFixSibling, true, "pre-fix role-name-only check would wrongly accept a sibling-only grant");
  const postFixSibling = effectiveDashboardRoles(siblingOnly).length === 0;
  assert.equal(postFixSibling, true, "post-fix scope filter denies a sibling-only grant");

  console.log("check-dashboard-staff-privacy: all scope-filter assertions passed");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
