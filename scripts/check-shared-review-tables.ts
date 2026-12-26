import assert from "node:assert/strict";
import { createTestDb } from "./db-fixtures";

// The review tables are shared: Franchisor.id changes their status without a decision token.
// A trigger that requires one would break approvals there.
const db = createTestDb();
const rows = db.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name IN ('franchise_claims', 'listing_edit_suggestions', 'franchise_submission_reviews')").all() as { name: string; sql: string }[];
assert.ok(rows.length > 0, "expected the existing review guards to be loaded");
assert.deepEqual(rows.filter((row) => row.sql.includes("decision_token")).map((row) => row.name), []);
console.log("shared review table check passed");
