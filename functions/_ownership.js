// Shared ownership predicate: pending or rejected applications are not owned
// listings, and must not grant lead access, editing or purchase controls.
export function ownableFranchiseSql(alias = "f") {
  return `${alias}.status <> 'pending_review' AND NOT EXISTS (
    SELECT 1 FROM franchise_submission_reviews __r
    WHERE __r.franchise_id = ${alias}.id AND __r.status IN ('pending', 'rejected')
  )`;
}
