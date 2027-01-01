// The one predicate that says a certificate assignment a caller read is still the current one. Recovery, the
// base-letter reservation and the prepared letter all judge it here, by the database clock, inside their own statement.
import { PUBLIC_LISTING_PREDICATE } from "../src/lib/public-predicate.mjs";
import {
  BRAND_PROOF_SITE_ID, EVIDENCE_MODE, LEASE_LIVE_SQL, OPEN_ATTEMPT_SQL, UPLOAD_OPEN_SQL, qualifiedPolicyGuardSql,
} from "./_brand-proof-core.js";

// The values read, compared again inside the statement that acts on them. Bound once, from one read.
export const CAPTURED_SQL = `bp.id = ? AND bp.state = ? AND bp.infra_retry_count = ? AND bp.material_generation = ?
  AND bp.activation_version = ? AND bp.policy_version IS ? AND bp.certificate_sha256 IS ? AND bp.base_pdf_sha256 IS ?
  AND bp.signed_letter_sha256 IS ? AND bp.statement_digest IS ? AND bp.snapshot_digest IS ?
  AND bp.requester_user_id = ? AND bp.requester_identity_id IS ? AND bp.target_owner_user_id IS ?
  AND bp.publication_id = ?`;
export const capturedParams = (p) => [
  p.id, p.state, Number(p.infra_retry_count || 0), Number(p.material_generation), Number(p.activation_version),
  p.policy_version, p.certificate_sha256, p.base_pdf_sha256, p.signed_letter_sha256, p.statement_digest,
  p.snapshot_digest, p.requester_user_id, p.requester_identity_id, p.target_owner_user_id, p.publication_id,
];

// Whether work on `bp` is still allowed, by the database clock: deadlines, the people, the listing, the material and
// the switched-on policy. It takes one parameter: whether a test policy counts.
export const CURRENT_SQL = `bp.purpose = 'badge' AND bp.evidence_mode = '${EVIDENCE_MODE}'
  AND ${UPLOAD_OPEN_SQL}
  AND (bp.state <> 'letter_check' OR bp.challenge_expires_at IS NULL
       OR (datetime(julianday(bp.challenge_expires_at)) = bp.challenge_expires_at AND bp.challenge_expires_at >= datetime('now')))
  AND EXISTS (SELECT 1 FROM users u WHERE u.id = bp.requester_user_id AND u.status = 'active')
  AND NOT EXISTS (SELECT 1 FROM user_blocks ub WHERE ub.user_id = bp.requester_user_id AND ub.revoked_at IS NULL)
  AND EXISTS (SELECT 1 FROM user_identities ui WHERE ui.id = bp.requester_identity_id AND ui.user_id = bp.requester_user_id AND ui.revoked_at IS NULL)
  AND (bp.target_owner_user_id IS NULL OR EXISTS (SELECT 1 FROM users t WHERE t.id = bp.target_owner_user_id AND t.status = 'active'))
  AND EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = bp.requester_user_id AND ur.role = 'franchisor'
              AND (ur.scope_type = 'network' OR ur.site_id = '${BRAND_PROOF_SITE_ID}'))
  AND EXISTS (SELECT 1 FROM franchises f JOIN franchise_site_publications p ON p.franchise_id = f.id
              WHERE f.id = bp.franchise_id AND p.id = bp.publication_id AND p.site_id = bp.site_id
                AND f.owner_user_id = bp.requester_user_id AND ${PUBLIC_LISTING_PREDICATE})
  AND EXISTS (SELECT 1 FROM brand_proof_generations g WHERE g.site_id = bp.site_id AND g.publication_id = bp.publication_id AND g.generation = bp.material_generation)
  AND EXISTS (SELECT 1 FROM brand_proof_control c WHERE c.control_key = bp.site_id AND c.auto_enabled = 1
              AND c.activation_version = bp.activation_version AND c.active_policy_version = bp.policy_version
              AND ${qualifiedPolicyGuardSql("c", "bp.policy_version")})`;

export const allowTestPins = (env) => (env?.BRAND_PROOF_ALLOW_TEST_PINS === "1" ? 1 : 0);

// The captured certificate revision, its lease and original expiry, the permission to work, and this assignment's
// open history row for the same operation and versions, or no open row at all for a lease made before 0065.
// `live` is how the lease must stand: running, or for recovery run out.
export function assignmentCondition({ env, proof, leaseToken, digest, operationId, live = LEASE_LIVE_SQL }) {
  return {
    sql: `EXISTS (SELECT 1 FROM brand_proofs bp WHERE ${CAPTURED_SQL} AND bp.state = 'certificate_check'
      AND bp.lease_token = ? AND bp.lease_expires_at = ? AND ${live} AND ${CURRENT_SQL})
    AND (EXISTS (SELECT 1 FROM brand_proof_settlements s WHERE s.proof_id = ? AND s.stage = ? AND s.lease_digest = ?
           AND s.outcome IN ${OPEN_ATTEMPT_SQL} AND s.operation_id = ? AND s.activation_version = ?
           AND s.material_generation = ? AND s.policy_version = ?)
      OR NOT EXISTS (SELECT 1 FROM brand_proof_settlements s WHERE s.proof_id = ? AND s.stage = ? AND s.outcome IN ${OPEN_ATTEMPT_SQL}))`,
    params: [
      ...capturedParams(proof), leaseToken, proof.lease_expires_at, allowTestPins(env), proof.id, proof.state, digest,
      operationId, Number(proof.activation_version), Number(proof.material_generation), proof.policy_version,
      proof.id, proof.state,
    ],
  };
}
