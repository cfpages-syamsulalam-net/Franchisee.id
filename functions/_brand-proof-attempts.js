// One claimed brand-proof check, from claim to its single final outcome (table brand_proof_settlements, 0065).
// A claim opens one history row in the same batch as the lease. A saved result, a release, recovery or a superseding
// change closes it, exactly once. The raw lease token stays only on the live proof; history holds its SHA-256.
import { commitGuardStatements, decisionToken } from "./_review-guards.js";
import { randomId } from "./_dashboard-utils.js";
import {
  BRAND_PROOF_SITE_ID,
  BUDGET,
  CAPACITY_CONFIRMED_SQL,
  DEFER_REASON_CODES,
  INFRA_REASON_CODES,
  LEASE_LIVE_SQL,
  OPEN_ATTEMPT_SQL,
  addDaysIso,
  dropPreparationStatement,
  isContention,
  leaseDigestHex,
  leaseOperationId,
  openAttemptStatement,
  sqlNowIso,
} from "./_brand-proof-core.js";
import { CAPTURED_SQL, CURRENT_SQL, allowTestPins, assignmentCondition, capturedParams } from "./_brand-proof-assignment.js";
import { preparationStatements } from "./_brand-proof-preparation.js";

const CHECK_STAGES = ["certificate_check", "letter_check"];
const CHECK_STAGES_SQL = "('certificate_check', 'letter_check')";

// The one projection that claim, legacy import, release and recovery read; leaseOperationId needs its evidence
// members, and the guards below compare the rest with what was read.
const ATTEMPT_COLUMNS = [
  "id", "state", "purpose", "evidence_mode", "policy_version", "activation_version", "material_generation",
  "certificate_sha256", "base_pdf_sha256", "signed_letter_sha256", "statement_digest", "challenge_hash",
  "challenge_expires_at", "lease_token", "lease_expires_at", "next_eligible_at", "upload_deadline_at",
  "infra_retry_count", "requester_user_id", "requester_identity_id", "target_owner_user_id", "publication_id",
  "franchise_id", "snapshot_digest",
].map((column) => `bp.${column}`).join(", ");

// A base letter whose storage write is not confirmed. New work and settlement wait for it.
const PENDING_BASE_FROM = `FROM brand_proof_files pf WHERE pf.proof_id = bp.id AND pf.role = 'base_letter'
  AND pf.state = 'put_in_flight'`;
const PENDING_WRITE_SQL = `EXISTS (SELECT 1 ${PENDING_BASE_FROM})`;

const backoffIso = (now) => sqlNowIso(new Date(now.getTime() + BUDGET.INFRA_RETRY_BACKOFF_SECONDS * 1000));

// Hands out the next check due, in the order the return plan assumes (_brand-proof-schedule.js): letters before
// certificates, each soonest hard end first. Returns null when there is none, or another request got there first.
// Due means due at `cutoff`, the run's scheduled tick (runCutoff); `now` is the clock for the lease and everything else.
export async function claimAttempt(db, { env, control, workerId, cutoff, now = new Date() }) {
  const nowIso = sqlNowIso(now);
  const pins = allowTestPins(env);
  const proof = await db
    .prepare(
      `SELECT ${ATTEMPT_COLUMNS} FROM brand_proofs bp
       WHERE bp.state IN ${CHECK_STAGES_SQL} AND bp.lease_token IS NULL AND bp.next_eligible_at IS NOT NULL
         AND bp.next_eligible_at <= ? AND bp.policy_version = ? AND bp.activation_version = ?
         AND (bp.state = 'letter_check' OR ? = 1)
         AND ${CURRENT_SQL}
         AND NOT ${PENDING_WRITE_SQL}
         AND NOT EXISTS (SELECT 1 FROM brand_proof_settlements s WHERE s.proof_id = bp.id AND s.stage = bp.state AND s.outcome IN ${OPEN_ATTEMPT_SQL})
       ORDER BY bp.state = 'letter_check' DESC,
         MIN(bp.upload_deadline_at, COALESCE(bp.challenge_expires_at, bp.upload_deadline_at)) ASC,
         bp.next_eligible_at ASC, bp.id ASC
       LIMIT 1`,
    )
    .bind(cutoff, control.policy.policy_version, control.activationVersion, control.capacityConfirmed ? 1 : 0, pins)
    .first();
  if (!proof) return null;

  const leaseToken = `lease_${randomId()}`;
  const expiresAt = sqlNowIso(new Date(now.getTime() + BUDGET.LEASE_SECONDS * 1000));
  const digest = await leaseDigestHex(leaseToken);
  const operationId = await leaseOperationId(proof);
  try {
    await db.batch([
      db.prepare(
        `UPDATE brand_proofs SET lease_token = ?, lease_owner = ?, lease_expires_at = ?, next_eligible_at = ?, updated_at = ?
         WHERE id = ? AND lease_token IS NULL AND next_eligible_at <= ? AND material_generation = ?`,
      ).bind(leaseToken, workerId, expiresAt, expiresAt, nowIso, proof.id, cutoff, Number(proof.material_generation)),
      openAttemptStatement(db, { proof, digest, operationId, dueAt: expiresAt, nowIso }),
      ...commitGuardStatements(
        db,
        decisionToken(),
        `EXISTS (SELECT 1 FROM brand_proofs bp WHERE ${CAPTURED_SQL} AND bp.lease_token = ? AND bp.lease_expires_at = ?
           AND ${CURRENT_SQL} AND NOT ${PENDING_WRITE_SQL} AND (bp.state = 'letter_check' OR ${CAPACITY_CONFIRMED_SQL}))
         AND EXISTS (SELECT 1 FROM brand_proof_settlements s WHERE s.proof_id = ? AND s.stage = ? AND s.lease_digest = ?
           AND s.outcome = 'leased' AND s.operation_id = ? AND s.activation_version = ? AND s.material_generation = ?
           AND s.policy_version = ? AND s.due_at = ?)`,
        [
          ...capturedParams(proof), leaseToken, expiresAt, pins, BRAND_PROOF_SITE_ID,
          proof.id, proof.state, digest, operationId, Number(proof.activation_version),
          Number(proof.material_generation), proof.policy_version, expiresAt,
        ],
      ),
    ]);
  } catch (err) {
    if (!isContention(err)) throw err;
    return null;
  }
  return {
    proof_id: proof.id,
    stage: proof.state,
    lease_token: leaseToken,
    lease_expires_at: expiresAt,
    material_generation: proof.material_generation,
    activation_version: proof.activation_version,
    policy_version: proof.policy_version,
  };
}

const conflict = (reason = "lease_conflict") => ({ ok: false, reason });
const isOpen = (row) => row.outcome === "leased" || row.outcome === "reconciling";

async function savedAttempts(db, { proofId, stage, digest }) {
  const res = await db
    .prepare(
      `SELECT stage, outcome, operation_id, activation_version, material_generation, policy_version, reason_code, source,
              result_fingerprint, retry_count, next_eligible_at
       FROM brand_proof_settlements WHERE proof_id = ? AND lease_digest = ?${stage ? " AND stage = ?" : ""}`,
    )
    .bind(...(stage ? [proofId, digest, stage] : [proofId, digest]))
    .all();
  return res.results || [];
}

// What a closed attempt answers to a repeat: only the identical request gets the saved result again.
function replay(row, { source, reason, operationId, fingerprint }) {
  const sameOperation = operationId === null || row.operation_id === operationId;
  if ((row.outcome === "retried" || row.outcome === "exhausted" || row.outcome === "deferred")
    && row.source === source && row.reason_code === reason && sameOperation && fingerprint === null) {
    return {
      ok: true, replayed: true, exhausted: row.outcome === "exhausted", deferred: row.outcome === "deferred",
      retryCount: Number(row.retry_count), nextEligibleAt: row.next_eligible_at,
    };
  }
  return conflict("settlement_conflict");
}

const sameVersions = (row, proof) => Number(row.activation_version) === Number(proof.activation_version)
  && Number(row.material_generation) === Number(proof.material_generation)
  && row.policy_version === proof.policy_version;

// The one record of a base-letter write that storage has not confirmed. Everything is compared inside the writing
// batch: the captured proof, its lease and original expiry, the permission to work, this assignment's open history
// row or none at all, and the slot itself. A lease made before 0065 gets its row here. `dueAt` postpones the next
// look; the original expiry stays on the proof.
async function uncertainWrite(db, { env, proof, leaseToken, fileId, dueAt = null, live, nowIso }) {
  const digest = await leaseDigestHex(leaseToken);
  const operationId = await leaseOperationId(proof);
  const key = [proof.id, proof.state, digest];
  const { sql: condition, params } = assignmentCondition({ env, proof, leaseToken, digest, operationId, live });
  return {
    before: commitGuardStatements(db, decisionToken(), condition, params),
    after: [
      openAttemptStatement(db, { proof, digest, operationId, dueAt: proof.lease_expires_at, nowIso, orIgnore: true }),
      db.prepare(
        `UPDATE brand_proof_settlements SET outcome = 'reconciling', due_at = COALESCE(?, due_at), base_file_id = ?, updated_at = ?
         WHERE proof_id = ? AND stage = ? AND lease_digest = ? AND outcome IN ${OPEN_ATTEMPT_SQL}`,
      ).bind(dueAt, fileId, nowIso, ...key),
      ...commitGuardStatements(
        db,
        decisionToken(),
        `EXISTS (SELECT 1 FROM brand_proof_settlements WHERE proof_id = ? AND stage = ? AND lease_digest = ?
           AND outcome = 'reconciling' AND operation_id = ? AND base_file_id = ?)
         AND EXISTS (SELECT 1 FROM brand_proof_files WHERE id = ? AND proof_id = ? AND role = 'base_letter' AND state = 'put_in_flight')`,
        [...key, operationId, fileId, fileId, proof.id],
      ),
    ],
    holds: async () => Number((await db.prepare(`SELECT CASE WHEN ${condition} THEN 1 ELSE 0 END AS ok`).bind(...params).first())?.ok) === 1,
  };
}

// What the slot reservation of the worker's base letter records with the slot, in its batch: the uncertain write and,
// for a framed request, the prepared result. An older prepared result of this proof goes either way.
export async function reservationLink(db, { env, proof, leaseToken, fileId, receiptSha, prepared = null, nowIso }) {
  const write = await uncertainWrite(db, { env, proof, leaseToken, fileId, live: LEASE_LIVE_SQL, nowIso });
  return {
    before: write.before,
    after: [...write.after, ...preparationStatements(db, { proof, fileId, receiptSha, prepared, nowIso })],
    holds: write.holds,
  };
}

// One batch that charges one retry, or the last one, or puts the check off without a charge (DEFER_REASON_CODES). Each
// saves the count of charges as it then stands, so that a repeat is answered the same. `row` is null for a lease made before 0065: its history row is
// written inside the same batch. Throws on a lost race; the caller resolves the winner.
async function chargeAttempt(db, env, { proof, row, digest, source, reason, now }) {
  const nowIso = sqlNowIso(now);
  const pins = allowTestPins(env);
  const deferred = DEFER_REASON_CODES.has(reason);
  const count = Number(proof.infra_retry_count || 0) + (deferred ? 0 : 1);
  const exhausted = !deferred && count >= BUDGET.INFRA_MAX_RETRIES;
  const outcome = deferred ? "deferred" : exhausted ? "exhausted" : "retried";
  const state = exhausted ? "unverified" : proof.state;
  const nextAt = exhausted ? null : backoffIso(now);
  const operationId = row ? row.operation_id : await leaseOperationId(proof);
  const key = [proof.id, proof.state, digest];
  // A release needs the live lease; recovery needs the same lease after it ran out.
  const held = `EXISTS (SELECT 1 FROM brand_proofs bp WHERE ${CAPTURED_SQL} AND bp.lease_token = ?
      AND bp.lease_expires_at = ? AND bp.lease_expires_at ${source === "recovery" ? "<" : ">="} datetime('now')
      AND ${CURRENT_SQL} AND NOT ${PENDING_WRITE_SQL})
    AND ${row
    ? `EXISTS (SELECT 1 FROM brand_proof_settlements s WHERE s.proof_id = ? AND s.stage = ? AND s.lease_digest = ?
         AND s.outcome IN ${OPEN_ATTEMPT_SQL} AND s.operation_id = ? AND s.activation_version = ?
         AND s.material_generation = ? AND s.policy_version = ?)`
    : `NOT EXISTS (SELECT 1 FROM brand_proof_settlements s WHERE s.proof_id = ? AND s.stage = ? AND s.outcome IN ${OPEN_ATTEMPT_SQL})`}`;
  const heldParams = [
    ...capturedParams(proof), proof.lease_token, proof.lease_expires_at, pins,
    ...(row ? [...key, operationId, Number(row.activation_version), Number(row.material_generation), row.policy_version] : [proof.id, proof.state]),
  ];

  const statements = [
    ...commitGuardStatements(db, decisionToken(), held, heldParams),
    ...(row ? [] : [openAttemptStatement(db, { proof, digest, operationId, dueAt: proof.lease_expires_at, nowIso })]),
    db.prepare(
      `UPDATE brand_proofs
       SET state = ?, reason_code = ?, infra_retry_count = ?, lease_token = NULL, lease_owner = NULL,
           lease_expires_at = NULL, next_eligible_at = ?, summary_purge_due_at = COALESCE(summary_purge_due_at, ?),
           updated_at = ?
       WHERE id = ? AND lease_token = ?`,
    ).bind(
      state, exhausted ? "infra_retry_exhausted" : reason, count, nextAt,
      exhausted ? addDaysIso(now, BUDGET.RETENTION_SUMMARY_DAYS) : null, nowIso, proof.id, proof.lease_token,
    ),
    db.prepare(
      `UPDATE brand_proof_settlements
       SET outcome = ?, retry_count = ?, next_eligible_at = ?, settled_at = ?, updated_at = ?, reason_code = ?, source = ?
       WHERE proof_id = ? AND stage = ? AND lease_digest = ? AND outcome IN ${OPEN_ATTEMPT_SQL}`,
    ).bind(outcome, count, nextAt, nowIso, nowIso, reason, source, ...key),
    ...(exhausted ? [
      dropPreparationStatement(db, { proofs: "bp.id = ?", params: [proof.id] }),
      db.prepare(
        `UPDATE brand_proof_files SET state = 'delete_pending', purge_due_at = ?, updated_at = ?
         WHERE proof_id = ? AND state IN ('reserved', 'stored')`,
      ).bind(nowIso, nowIso, proof.id),
      db.prepare(
        `UPDATE brand_proof_files SET cancel_requested_at = COALESCE(cancel_requested_at, ?), updated_at = ?
         WHERE proof_id = ? AND state = 'put_in_flight'`,
      ).bind(nowIso, nowIso, proof.id),
    ] : []),
    ...commitGuardStatements(
      db,
      decisionToken(),
      `EXISTS (SELECT 1 FROM brand_proofs bp WHERE bp.id = ? AND bp.state = ? AND bp.lease_token IS NULL
         AND bp.infra_retry_count = ? AND bp.next_eligible_at IS ?)
       AND EXISTS (SELECT 1 FROM brand_proof_settlements s WHERE s.proof_id = ? AND s.stage = ? AND s.lease_digest = ?
         AND s.outcome = ? AND s.retry_count IS ? AND s.next_eligible_at IS ? AND s.reason_code = ? AND s.source = ?)`,
      [proof.id, state, count, nextAt, ...key, outcome, count, nextAt, reason, source],
    ),
  ];
  await db.batch(statements);
  return { ok: true, exhausted, deferred, retryCount: count, nextEligibleAt: nextAt };
}

// The one way a failed check is charged. `stage` may be null: the lease digest then has to name exactly one attempt.
// A saved outcome is answered first, even when the proof has moved on since.
export async function settleAttempt(db, env, {
  proofId, stage = null, leaseToken, source, reason, operationId = null, fingerprint = null,
}, now = new Date()) {
  if (!INFRA_REASON_CODES.has(reason)) return conflict("invalid_reason_code");
  if (source !== "release" && source !== "recovery") return conflict("invalid_source");
  if (!proofId || !leaseToken) return conflict();
  const digest = await leaseDigestHex(leaseToken);
  const request = { proofId, stage, digest, source, reason, operationId, fingerprint };
  const saved = await savedAttempts(db, request);
  if (saved.length > 1) return conflict();
  const row = saved[0] || null;
  if (row && !isOpen(row)) return replay(row, request);

  const proof = await db
    .prepare(
      `SELECT ${ATTEMPT_COLUMNS}, CASE WHEN ${CURRENT_SQL} THEN 1 ELSE 0 END AS is_current, ${PENDING_WRITE_SQL} AS write_pending
       FROM brand_proofs bp WHERE bp.id = ?`,
    )
    .bind(allowTestPins(env), proofId)
    .first();
  if (!proof || !CHECK_STAGES.includes(proof.state) || proof.lease_token !== leaseToken
    || (stage && proof.state !== stage) || (row && row.stage !== proof.state)) return conflict();
  // Only a certificate check has a picture to read.
  if (DEFER_REASON_CODES.has(reason) && (source !== "release" || proof.state !== "certificate_check")) {
    return conflict("invalid_reason_code");
  }
  const nowIso = sqlNowIso(now);
  const expired = !proof.lease_expires_at || proof.lease_expires_at < nowIso;
  if (!proof.lease_expires_at || (source === "recovery" ? !expired : expired)) return conflict();
  if (!Number(proof.is_current) || (row && !sameVersions(row, proof))) return conflict();
  if (operationId !== null && operationId !== (row ? row.operation_id : await leaseOperationId(proof))) return conflict();
  // Nothing is written for a release while the storage write is unconfirmed: the reservation recorded it, or recovery
  // will.
  if (Number(proof.write_pending)) return conflict("write_pending");
  try {
    return await chargeAttempt(db, env, { proof, row, digest, source, reason, now });
  } catch (err) {
    if (!isContention(err)) throw err;
    const winner = await savedAttempts(db, request);
    return winner.length === 1 && !isOpen(winner[0]) ? replay(winner[0], request) : conflict();
  }
}

// One expired assignment. `attempt` is its history row, or null for a lease made before 0065. Returns true only
// for a confirmed transition. A lease is expired when it ran out before `cutoff`, the run's tick.
async function recoverOne(db, env, proof, attempt, now, cutoff) {
  const nowIso = sqlNowIso(now);
  const digest = proof.lease_token ? await leaseDigestHex(proof.lease_token) : null;
  const held = attempt ? proof.state === attempt.stage && digest === attempt.lease_digest : true;
  if (held && !(proof.lease_expires_at && proof.lease_expires_at < cutoff)) return false;
  if (held && Number(proof.is_current) && (!attempt || sameVersions(attempt, proof))) {
    if (proof.pending_base_id) {
      const write = await uncertainWrite(db, {
        env, proof, leaseToken: proof.lease_token, fileId: proof.pending_base_id, dueAt: backoffIso(now),
        live: "bp.lease_expires_at < datetime('now')", nowIso,
      });
      await db.batch([...write.before, ...write.after]);
      return false;
    }
    await chargeAttempt(db, env, { proof, row: attempt, digest, source: "recovery", reason: "timeout", now });
    return true;
  }
  // Cancelled, replaced or superseded work is closed without a charge. A dead lease still on the proof is removed;
  // another assignment's lease is never touched.
  const res = await db.batch([
    ...(attempt ? [db.prepare(
      `UPDATE brand_proof_settlements SET outcome = 'obsolete', settled_at = ?, updated_at = ?
       WHERE proof_id = ? AND stage = ? AND lease_digest = ? AND outcome IN ${OPEN_ATTEMPT_SQL}`,
    ).bind(nowIso, nowIso, attempt.proof_id, attempt.stage, attempt.lease_digest)] : []),
    ...(held ? [db.prepare(
      `UPDATE brand_proofs SET lease_token = NULL, lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
       WHERE id = ? AND lease_token = ? AND lease_expires_at < ?`,
    ).bind(nowIso, proof.id, proof.lease_token, nowIso)] : []),
  ]);
  return Number(res[0]?.meta?.changes || 0) >= 1;
}

// Recovery in maintenance: at most `limit` expired assignments, from open history and from leases older than it.
// `reserve` D1 calls of the shared budget are left for the work that follows. What is picked up is what had run out, or
// fallen due for another look, by `cutoff`: the run's tick, the same one its claims use and the plan assumes.
export async function recoverExpiredAttempts(db, env, { now = new Date(), cutoff, budget, reserve = 0, limit = 2 }) {
  const out = { settled: 0, hasMore: false, error: null };
  const pins = allowTestPins(env);
  const spend = () => {
    if (!budget.canD1(1 + reserve)) return false;
    budget.useD1(1);
    return true;
  };
  if (!spend()) return { ...out, hasMore: true };
  try {
    const columns = `${ATTEMPT_COLUMNS}, CASE WHEN ${CURRENT_SQL} THEN 1 ELSE 0 END AS is_current,
      (SELECT pf.id ${PENDING_BASE_FROM}) AS pending_base_id`;
    const res = await db
      .prepare(
        `SELECT * FROM (
           SELECT s.proof_id AS attempt_proof_id, s.stage AS attempt_stage, s.lease_digest AS attempt_digest,
                  s.operation_id AS attempt_operation_id, s.activation_version AS attempt_activation_version,
                  s.material_generation AS attempt_material_generation, s.policy_version AS attempt_policy_version, ${columns}
           FROM brand_proof_settlements s LEFT JOIN brand_proofs bp ON bp.id = s.proof_id
           WHERE s.outcome IN ${OPEN_ATTEMPT_SQL} AND s.due_at <= ?
           ORDER BY s.due_at, s.proof_id, s.stage LIMIT ?)
         UNION ALL
         SELECT * FROM (
           SELECT NULL, NULL, NULL, NULL, NULL, NULL, NULL, ${columns}
           FROM brand_proofs bp
           WHERE bp.lease_token IS NOT NULL AND bp.state IN ${CHECK_STAGES_SQL} AND bp.lease_expires_at < ?
             AND NOT EXISTS (SELECT 1 FROM brand_proof_settlements s WHERE s.proof_id = bp.id AND s.stage = bp.state AND s.outcome IN ${OPEN_ATTEMPT_SQL})
           ORDER BY bp.lease_expires_at, bp.id LIMIT ?)`,
      )
      .bind(pins, cutoff, limit, pins, cutoff, limit)
      .all();
    const rows = res.results || [];
    const open = rows.filter((r) => r.attempt_proof_id);
    out.hasMore = rows.length >= limit;
    for (const row of [...open, ...rows.filter((r) => !r.attempt_proof_id)].slice(0, limit)) {
      if (!spend()) { out.hasMore = true; break; }
      const attempt = row.attempt_proof_id ? {
        proof_id: row.attempt_proof_id,
        stage: row.attempt_stage,
        lease_digest: row.attempt_digest,
        operation_id: row.attempt_operation_id,
        activation_version: row.attempt_activation_version,
        material_generation: row.attempt_material_generation,
        policy_version: row.attempt_policy_version,
      } : null;
      try {
        if (await recoverOne(db, env, row, attempt, now, cutoff)) out.settled += 1;
        else out.hasMore = true;
      } catch (err) {
        if (!isContention(err)) throw err;
        out.hasMore = true;
      }
    }
  } catch {
    out.error = "recovery_failed";
    out.hasMore = true;
  }
  return out;
}
