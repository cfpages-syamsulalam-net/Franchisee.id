// Commit guards for writers. Each pair inserts a temporary row whose CHECK fails when the condition is false,
// which aborts the whole batch. Imports only modules that import nothing, so no writer gets an import cycle.
import { ownableFranchiseSql } from "./_ownership.js";
import { namedPaths } from "./_object-paths.mjs";
export function commitGuard(db, condition, params) {
  const token = `writer_${crypto.randomUUID()}`;
  return [
    db
      .prepare(`INSERT INTO review_commit_guards (token, ok) SELECT ?, CASE WHEN ${condition} THEN 1 ELSE 0 END`)
      .bind(token, ...params),
    db.prepare("DELETE FROM review_commit_guards WHERE token = ?").bind(token),
  ];
}

// Nothing is stored for a person once the account is no longer active (account erasure, suspension).
export function activeActorStatements(db, userId) {
  return commitGuard(db, "EXISTS (SELECT 1 FROM users WHERE id = ? AND status = 'active')", [userId]);
}

export function activeActorCondition(userId) {
  return { sql: "EXISTS (SELECT 1 FROM users WHERE id = ? AND status = 'active')", params: [userId] };
}

// The person still owns this listing, directly or through their franchisor profile, when the write lands.
export function ownedListingCondition(franchiseId, userId) {
  return {
    sql: `EXISTS (SELECT 1 FROM franchises f WHERE f.id = ?
       AND (f.owner_user_id = ? OR f.franchisor_profile_id IN (SELECT id FROM franchisor_profiles WHERE user_id = ?))
       AND ${ownableFranchiseSql("f")})`,
    params: [franchiseId, userId, userId],
  };
}

export function ownedListingStatements(db, franchiseId, userId) {
  const condition = ownedListingCondition(franchiseId, userId);
  return commitGuard(db, condition.sql, condition.params);
}

// An object the cleanup queue holds, has removed or is being written under is never attached again, whichever host or
// bucket label a written URL uses: the match is on the key, also after the address is parsed and decoded as the
// cleanup reads it. A value that cannot be classified is refused. Reads the queue once, only for path-like values.
export function unreservedObjectStatements(db, values) {
  const written = [];
  for (const value of values) {
    if (typeof value !== "string" || !/\/|\\|%2f/i.test(value)) continue;
    const paths = namedPaths(value);
    if (!paths) return commitGuard(db, "0 = 1", []);
    written.push(value, ...paths);
  }
  if (!written.length) return [];
  return commitGuard(db, "NOT EXISTS (SELECT 1 FROM asset_cleanup_outbox WHERE r2_key <> '' AND instr(?, r2_key) > 0)", [written.join("\n")]);
}

/**
 * True only for one well-formed reply per statement of a batch. A missing, partial or malformed reply says nothing
 * about whether the batch ran. `need` maps a statement to `{ exact }` or `{ min }` changed rows.
 */
export function acknowledged(results, statements, need) {
  if (!Array.isArray(results) || results.length !== statements.length) return false;
  return statements.every((statement, index) => {
    if (!Object.hasOwn(results, index)) return false;
    const reply = results[index];
    if (!reply || typeof reply !== "object" || reply.success !== true || reply.error != null) return false;
    const changes = reply.meta?.changes;
    if (!Number.isSafeInteger(changes) || changes < 0) return false;
    const rule = need.get(statement);
    if (rule?.exact !== undefined) return changes === rule.exact;
    return changes >= (rule?.min ?? 0);
  });
}
