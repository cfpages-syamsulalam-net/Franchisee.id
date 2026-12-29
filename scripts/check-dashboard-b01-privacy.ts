// @ts-nocheck -- offline test fixture, run with tsx
import assert from "node:assert/strict";

// @ts-ignore Pages Functions are JavaScript modules without generated declarations.
import { isAdmin, isNetworkAdmin } from "../functions/_dashboard-utils.js";
import { effectiveDashboardRoles } from "../functions/dashboard-data.js";
import { getLeadSummary } from "../functions/_dashboard-queries.js";

const SITE = "site_franchisee_id";

const networkAdmin = [{ role: "admin", scope_type: "network", scope_id: "network", site_id: null }];
const siteAdmin = [{ role: "admin", scope_type: "site", scope_id: SITE, site_id: SITE }];
const staffSite = [{ role: "staff", scope_type: "site", scope_id: SITE, site_id: SITE }];
const siblingAdmin = [{ role: "admin", scope_type: "site", scope_id: "site_other", site_id: "site_other" }];
const noRoles = null;

function expectBool(label, actual, expected) {
  assert.equal(actual, expected, `${label}: expected ${expected}, got ${actual}`);
}

export async function main() {
  // 1. isNetworkAdmin: only network scope admin counts
  expectBool("network admin is network admin", isNetworkAdmin({ roles: networkAdmin }), true);
  expectBool("site admin is NOT network admin", isNetworkAdmin({ roles: siteAdmin }), false);
  expectBool("staff is NOT network admin", isNetworkAdmin({ roles: staffSite }), false);
  expectBool("sibling admin is NOT network admin", isNetworkAdmin({ roles: siblingAdmin }), false);
  expectBool("no roles is NOT network admin", isNetworkAdmin({ roles: noRoles }), false);

  // 2. isAdmin: any admin role counts (site-scoped after requireDashboardAccess)
  expectBool("isAdmin network admin", isAdmin({ roles: networkAdmin }), true);
  expectBool("isAdmin site admin", isAdmin({ roles: siteAdmin }), true);
  expectBool("isAdmin staff is false", isAdmin({ roles: staffSite }), false);

  // 3. effectiveDashboardRoles filters sibling-only admin out
  const effectiveSibling = effectiveDashboardRoles(siblingAdmin);
  assert.equal(effectiveSibling.length, 0, "effectiveDashboardRoles must drop sibling-only admin");

  // 4. getLeadSummary with staff=true returns count-only (no recent contact fields)
  const db = {
    prepare: () => ({
      bind: () => ({
        all: async () => ({ results: [] }),
        first: async () => null,
      }),
    }),
  } as unknown;

  const staffSummary = await getLeadSummary(db, { staff: true });
  assert.ok(!Array.isArray(staffSummary.recent) || staffSummary.recent.length === 0,
    "staff lead summary must not return recent rows with contact fields");
  assert.ok(staffSummary.by_status, "staff lead summary must still include by_status counts");

  console.log("check-dashboard-b01-privacy: all assertions passed");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
